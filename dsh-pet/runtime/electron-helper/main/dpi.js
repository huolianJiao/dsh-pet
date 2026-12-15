'use strict';
/**
 * DPI 与指针：主屏/逐屏缩放的探测与缓存、强制缩放开关、渲染端 scale 换算、光标位置。
 *
 * 线性化必须赶在 ready 之前 appendSwitch，所以工厂在 main.js 顶层调用；探测子进程复用同一个
 * main.js（mainPath 传入），只打一行主屏缩放与一行逐屏缩放就退出。启动时优先用缓存；缓存是旧值
 * （串流、远程桌面改过缩放）时窗口会按错误倍数建出来，运行期靠 displays 的自查 + setScales 纠正。
 * @module dsh-pet/runtime/electron-helper/main-dpi
 */

const path = require('node:path');
const { execFile, execFileSync } = require('node:child_process');
const { readFileSync, writeFileSync } = require('node:fs');
const { shouldLinearize, resolveForcedScale, resolvePetScale } = require('../dpi-linearization.js');

/**
 * 造 DPI/指针能力。
 *
 * @param deps.app - Electron app（userData 路径与命令行开关）。
 * @param deps.screen - Electron screen（主屏缩放与光标兜底）。
 * @param deps.mainPath - main.js 的绝对路径：探测子进程要重新拉起同一份脚本。
 * @param deps.linuxPointer - Linux 的 X11 指针提供者；其它平台传 null。
 * @param deps.dpiProbe - 本次是否是「只打印缩放」的探测子进程。
 * @param deps.dpiMark - 探测输出里的主屏缩放标记前缀。
 * @param deps.dpiDisplaysMark - 探测输出里的逐屏缩放标记前缀。
 * @param deps.forceDsf - DSH_PET_FORCE_DSF 原始值（未设置即 undefined）。
 */
function createDpi({
  app,
  screen,
  mainPath,
  linuxPointer,
  dpiProbe,
  dpiMark,
  dpiDisplaysMark = 'dsh-pet-display-scales:',
  forceDsf,
}) {
  /**
   * 当前光标位置（DIP）。
   * Linux：X11 QueryPointer 的实时值（物理像素 ÷ 缩放）；其余平台或查询尚未就绪：Electron 原生 API。
   */
  function currentPointer() {
    const raw = linuxPointer && linuxPointer.get();
    if (!raw) return screen.getCursorScreenPoint();
    const scale = screen.getPrimaryDisplay().scaleFactor || 1;
    return scale === 1 ? raw : { x: Math.round(raw.x / scale), y: Math.round(raw.y / scale) };
  }

  /** 缩放缓存文件（userData 在 ready 前即可用） */
  function dpiCacheFile() {
    return path.join(app.getPath('userData'), 'primary-scale.json');
  }

  /**
   * 读缓存：主屏缩放 + 逐屏真实缩放（display id → scaleFactor）。
   * 旧缓存只有 scaleFactor 没有 displays，调用方会当作缺逐屏数据重新探测一次。
   *
   * @returns 主屏缩放（0 = 缺失）与逐屏缩放表。
   */
  function readDpiCache() {
    try {
      const raw = JSON.parse(readFileSync(dpiCacheFile(), 'utf8'));
      const primaryScale = Number(raw.scaleFactor);
      const displayScales = new Map();
      if (Array.isArray(raw.displays)) {
        for (const item of raw.displays) {
          const id = Number(item && item.id);
          const scaleFactor = Number(item && item.scaleFactor);
          if (Number.isFinite(id) && Number.isFinite(scaleFactor) && scaleFactor > 0) {
            displayScales.set(id, scaleFactor);
          }
        }
      }
      return {
        primaryScale: Number.isFinite(primaryScale) && primaryScale > 0 ? primaryScale : 0,
        displayScales,
      };
    } catch {
      return { primaryScale: 0, displayScales: new Map() }; // 首次启动/文件损坏：当作无缓存，重新探测
    }
  }

  /**
   * 写缓存。
   *
   * @param primaryScale - 主屏真实缩放。
   * @param displayScales - 逐屏真实缩放表（display id → scaleFactor）。
   * @returns 是否写成功；写不进去时调用方要能说清「下次冷启动仍会读到旧值」。
   */
  function writeCachedScales(primaryScale, displayScales) {
    try {
      const displays = [...displayScales].map(([id, scaleFactor]) => ({ id, scaleFactor }));
      writeFileSync(dpiCacheFile(), JSON.stringify({ scaleFactor: primaryScale, displays }), 'utf8');
      return true;
    } catch (e) {
      console.error('[dsh-pet-desktop-helper] write dpi cache failed:', String(e && e.message ? e.message : e));
      return false;
    }
  }

  /** 从探测子进程的输出里抓主屏 scaleFactor（0 = 没抓到） */
  function parseProbeOutput(text) {
    const m = new RegExp(dpiMark + '([0-9.]+)').exec(String(text || ''));
    const v = m ? Number(m[1]) : 0;
    return Number.isFinite(v) && v > 0 ? v : 0;
  }

  /**
   * 从探测子进程的输出里抓逐屏 scaleFactor。
   *
   * 强制缩放生效后，主进程自己的 screen API 所有屏都只报 1；拖到一块真实缩放为 2 的屏上
   * 宠物不能保持 1 倍大小，只能靠探测子进程（没加开关）看到的逐屏真实值。
   *
   * @returns Map<displayId, scaleFactor>；没抓到时为空 Map。
   */
  function parseProbeDisplayScales(text) {
    const m = new RegExp(dpiDisplaysMark + '([^\\r\\n]+)').exec(String(text || ''));
    if (!m) return new Map();
    try {
      const list = JSON.parse(m[1]);
      const scales = new Map();
      if (Array.isArray(list)) {
        for (const item of list) {
          const id = Number(item && item.id);
          const scaleFactor = Number(item && item.scaleFactor);
          if (Number.isFinite(id) && Number.isFinite(scaleFactor) && scaleFactor > 0) {
            scales.set(id, scaleFactor);
          }
        }
      }
      return scales;
    } catch {
      return new Map();
    }
  }

  /** 探测子进程的环境与超时设置 */
  function dpiProbeOptions() {
    return {
      env: { ...process.env, DSH_PET_DPI_PROBE: '1', DSH_PET_BRIDGE: '0', DSH_PET_SMOKE: '0' },
      timeout: 20000,
      encoding: 'utf8',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    };
  }

  /**
   * 探测子进程的命令行开关。
   *
   * 必须与主进程同一套：沙箱起不来的机器上，宿主的自动回退会改用 --no-sandbox，不带上的话探测
   * 子进程一启动就 0x80000003，主进程活着、缓存却永远写不出来，每次开机都要白探一次。
   */
  function dpiProbeArgs() {
    const args = [];
    if (app.commandLine.hasSwitch?.('no-sandbox')) args.push('--no-sandbox');
    // Wayland 会话下宿主强制主进程走 --ozone-platform=x11，探测子进程必须透传同一后端，否则拿到原生 Wayland 缩放值错位
    const ozone = app.commandLine.getSwitchValue?.('ozone-platform');
    if (typeof ozone === 'string' && ozone) args.push('--ozone-platform=' + ozone);
    return args;
  }

  /**
   * 同步探测一次真实缩放（启动前用）。
   * 探测子进程复用 main.js 的 dpiProbe 分支；退出码不作数，只看 stdout 标记。
   *
   * @returns { primaryScale, displayScales }；探测失败或没抓到主屏值时返回 null。
   */
  function probeScalesSync() {
    let out = '';
    try {
      out = execFileSync(process.execPath, [...dpiProbeArgs(), mainPath, '--dsh-pet-dpi-probe'], dpiProbeOptions());
    } catch (e) {
      // 只认 stdout，不认退出码：不开窗口的 Electron 进程调 app.exit() 在 Windows 上偶发
      // 0xC0000005（退出期访问违例），但那时值早就写出来了，丢掉它纯属浪费一次冷启动。
      out = e && e.stdout ? String(e.stdout) : '';
      if (!parseProbeOutput(out)) {
        const detail = [
          e && e.status !== undefined ? 'status=' + e.status : '',
          e && e.stderr ? 'stderr=' + String(e.stderr).trim().slice(0, 300) : '',
        ]
          .filter(Boolean)
          .join(' ');
        console.error(
          '[dsh-pet-desktop-helper] dpi probe failed:',
          String(e && e.message ? e.message : e).split('\n')[0],
          detail,
        );
        return null;
      }
    }
    const primaryScale = parseProbeOutput(out);
    if (!(primaryScale > 0)) return null;
    return { primaryScale, displayScales: parseProbeDisplayScales(out) };
  }

  /**
   * 异步探一次真实缩放。
   *
   * 运行期自查发生在宠物已经在动的时候，不能像启动那样阻塞主进程 0.3–0.6 秒。本函数不写缓存，
   * 调用方比对后自行决定是否写缓存。
   *
   * @returns { primaryScale, displayScales }；探测失败或输出里没有主屏值时 null（不抛）。
   */
  function probeScalesAsync() {
    return new Promise((resolve) => {
      const done = (error, stdout) => {
        // 与同步版同一口径：退出码不作数，stdout 里有值就算数（退出期访问违例不影响已写出的值）
        const primaryScale = parseProbeOutput(stdout);
        if (!(primaryScale > 0) && error) {
          console.error(
            '[dsh-pet-desktop-helper] dpi probe failed:',
            String(error && error.message ? error.message : error).split('\n')[0],
          );
        }
        resolve(primaryScale > 0 ? { primaryScale, displayScales: parseProbeDisplayScales(stdout) } : null);
      };
      try {
        execFile(process.execPath, [...dpiProbeArgs(), mainPath, '--dsh-pet-dpi-probe'], dpiProbeOptions(), done);
      } catch (error) {
        console.error(
          '[dsh-pet-desktop-helper] dpi probe failed:',
          String(error && error.message ? error.message : error).split('\n')[0],
        );
        resolve(null);
      }
    });
  }

  /** 真实主屏 scaleFactor（探测所得；0 = 未知）。开启线性化后 screen API 只会报 1，只能靠它。 */
  let PRIMARY_SCALE = 0;
  /** 逐屏真实缩放（display id → scaleFactor）：窗口进入另一块屏时按它换算整窗缩放 */
  let DISPLAY_SCALES = new Map();
  /** 实际生效的强制缩放（0 = 未启用，坐标系维持修复前的逐屏 DIP） */
  let FORCED_SCALE = 0;
  if (shouldLinearize({ platform: process.platform, dpiProbe, forceDsf })) {
    // 探测失败只能退化为"不补偿"，不能把整个 helper 带走：受限令牌下
    // getPath('userData') 与探测子进程都可能失败，进程会在 ready 之前直接结束且无日志。
    try {
      let cached = readDpiCache();
      if (!(cached.primaryScale > 0) || cached.displayScales.size === 0) {
        const probed = probeScalesSync();
        if (probed) {
          cached = probed;
          writeCachedScales(cached.primaryScale, cached.displayScales);
        }
      }
      PRIMARY_SCALE = cached.primaryScale;
      DISPLAY_SCALES = cached.displayScales;
      const forced = resolveForcedScale({ forceDsf, primaryScale: PRIMARY_SCALE });
      if (forced > 0) {
        app.commandLine.appendSwitch('force-device-scale-factor', String(forced));
        FORCED_SCALE = forced;
      }
    } catch (error) {
      console.error(
        '[dsh-pet-desktop-helper] dpi 探测失败，按不补偿继续:',
        String(error && error.message ? error.message : error),
      );
      PRIMARY_SCALE = 0;
      DISPLAY_SCALES = new Map();
      FORCED_SCALE = 0;
    }
  }

  /**
   * 更新探测到的真实缩放（运行期自查用）。调用方随后要把新几何推给窗口，让它们按新缩放重挂。
   *
   * @param primaryScale - 探测到的真实主屏缩放；非数字或非正数时忽略。
   * @param displayScales - 逐屏真实缩放表；缺失或非法时忽略。
   */
  function setScales(primaryScale, displayScales) {
    const primary = Number(primaryScale);
    if (Number.isFinite(primary) && primary > 0) PRIMARY_SCALE = primary;
    if (displayScales instanceof Map) DISPLAY_SCALES = new Map(displayScales);
  }

  /**
   * 某块显示器的真实缩放；探测表里没有（刚插上还没刷新）先按主屏缩放兜底，避免先缩成一团。
   */
  function realScaleOf(display) {
    const known = DISPLAY_SCALES.get(Number(display.id));
    if (Number.isFinite(known) && known > 0) return known;
    if (PRIMARY_SCALE > 0) return PRIMARY_SCALE;
    return Number(display.scaleFactor) || 1;
  }

  /**
   * 渲染端的 CONFIG.scale 与窗口 zoomFactor：宿主基准 × 目标屏真实缩放 ÷ 强制缩放。
   * 线性化生效时 forced=1，即"这块屏上原来的逻辑大小"；未生效时 resolvePetScale 返回基准。
   */
  function petScaleForDisplay(display) {
    return resolvePetScale({
      baseScale: process.env.DSH_PET_SCALE,
      primaryScale: realScaleOf(display),
      forcedScale: FORCED_SCALE,
    });
  }

  /** 主屏（建窗初始位置）对应的窗口缩放 */
  function petScale() {
    return resolvePetScale({
      baseScale: process.env.DSH_PET_SCALE,
      primaryScale: PRIMARY_SCALE,
      forcedScale: FORCED_SCALE,
    });
  }

  return {
    currentPointer,
    dpiProbeArgs,
    petScale,
    petScaleForDisplay,
    probeScalesAsync,
    setScales,
    writeCachedScales,
    get primaryScale() {
      return PRIMARY_SCALE;
    },
    get forcedScale() {
      return FORCED_SCALE;
    },
    get displayScales() {
      return DISPLAY_SCALES;
    },
  };
}

module.exports = { createDpi };
