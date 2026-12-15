/**
 * 桌面端跨屏缩放：拖拽状态换算接线测试。
 *
 * 宠物从低缩放屏拖到高缩放屏时，整窗缩放与 CONFIG.scale 会切换；此时拖拽状态里缓存的是
 * 旧 CSS 坐标（指针按下位置、抓取偏移、轨迹、速度），不换算就会松手瞬移、随后 pointermove
 * 也错位。这里加载真实的 sprite/input.js，断言 onWindowScaleChanged 的换算结果。
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const globals = globalThis as unknown as Record<string, unknown>;

globals.PetSprite = function PetSprite() {};
globals.CONFIG = { scale: 1 };
globals.VIEW = { x: 0, y: 0, w: 1920, h: 1080 };
globals.toLocal = (value: number): number => value / (globals.CONFIG as { scale: number }).scale;
require('../../runtime/electron-helper/sprite/input.js');

const spriteProto = (globals.PetSprite as { prototype: Record<string, unknown> }).prototype;

/** 拖拽状态的最小结构（只覆盖换算用到的字段）。 */
interface DragState {
  active: boolean;
  dragging: boolean;
  sx: number;
  sy: number;
  petX: number;
  petY: number;
  grabDX: number;
  grabDY: number;
  pointerX: number;
  pointerY: number;
  anchorX: number;
  anchorY: number;
}

/** 拖拽换算用例用到的精灵替身。 */
interface DragSprite {
  dragState: DragState;
  dragTrail: Array<{ t: number; x: number; y: number }>;
  dragVel: { vx: number; vy: number };
  dragTarget: { x: number; y: number } | null;
  _lastFitKey: string | null;
  onWindowScaleChanged: (oldScale: number, newScale: number) => void;
}

/** 造一只只带拖拽态的替身，按真实公式填好按下时的抓取偏移。 */
function makeDragSprite(): DragSprite {
  const dragState: DragState = {
    active: true,
    dragging: true,
    sx: 1000,
    sy: 500,
    petX: 600,
    petY: 300,
    grabDX: 1000 - 0 - 600,
    grabDY: 500 - 0 - 300,
    pointerX: 1100,
    pointerY: 550,
    anchorX: 600 + 220,
    anchorY: 300 + 123.75,
  };
  const sprite = Object.create(spriteProto) as DragSprite;
  Object.assign(sprite, {
    dragState,
    dragTrail: [{ t: 1, x: 1000, y: 500 }],
    dragVel: { vx: 100, vy: -50 },
    dragTarget: { x: 700, y: 350 },
    _lastFitKey: 'old-key',
  });
  return sprite;
}

describe('sprite/input.js —— 跨屏换缩放后拖拽状态换算', () => {
  test('旧缩放 1 → 新缩放 2：指针/抓取点/轨迹/速度按物理位置与比例换算', () => {
    const sprite = makeDragSprite();
    (globals.CONFIG as { scale: number }).scale = 2;
    globals.VIEW = { x: 0, y: 0, w: 960, h: 540 };
    try {
      sprite.onWindowScaleChanged(1, 2);
      const d = sprite.dragState;
      assert.equal(d.sx, 500, '按下时的指针绝对 CSS 坐标按物理位置不变换算');
      assert.equal(d.sy, 250);
      assert.equal(d.petX, 100, '抓取偏移（CSS）不变：指针仍落在身体的同一比例位置');
      assert.equal(d.petY, 50);
      assert.equal(d.anchorX, 410, '弹弓锚点（按下时的中心）随坐标系减半');
      assert.equal(d.anchorY, 211.875);
      assert.deepEqual(sprite.dragTrail, [{ t: 1, x: 500, y: 250 }]);
      assert.deepEqual(sprite.dragVel, { vx: 50, vy: -25 });
      assert.deepEqual(sprite.dragTarget, { x: 150, y: 75 }, '当前指针对应的新目标 = 身体左上角 + 指针增量');
      assert.equal(sprite._lastFitKey, null, '窗口物理尺寸变了，下一帧必须重新上报落位');
    } finally {
      (globals.CONFIG as { scale: number }).scale = 1;
      globals.VIEW = { x: 0, y: 0, w: 1920, h: 1080 };
    }
  });

  test('非拖拽状态：只作废落位键，不动拖拽数据', () => {
    const sprite = makeDragSprite();
    sprite.dragState.active = false;
    (globals.CONFIG as { scale: number }).scale = 2;
    try {
      sprite.onWindowScaleChanged(1, 2);
      assert.equal(sprite._lastFitKey, null);
      assert.equal(sprite.dragState.sx, 1000, '没在拖拽就不用换算');
    } finally {
      (globals.CONFIG as { scale: number }).scale = 1;
    }
  });
});
