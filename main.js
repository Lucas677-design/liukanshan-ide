const { app, BrowserWindow, ipcMain, screen } = require('electron');

// ================= 窗口尺寸常量（与 index.html 里的 WINDOW_SIZE 保持一致）=================
const WINDOW_SIZE = {
  collapsed: { width: 180, height: 180 },
  expanded: { width: 440, height: 720 }
};

// 展开时窗口顶部上移的像素，形成“抽屉向下展开”的效果
const BREATH_PX = 30;

// 拖到屏幕边缘时至少保留的可点击像素，避免把桌宠拖丢
const KEEP_VISIBLE_PX = 48;

const DEBUG = process.env.LIUKANSHAN_DEBUG === '1';

let win = null;

// 展开前的位置与“展开期间用户是否拖动过”，用于收起时精确还原，避免桌宠越点越往上爬
let expandedFrom = null;
let draggedWhileExpanded = false;

function isAlive() {
  return !!win && !win.isDestroyed();
}

function isExpandedNow() {
  return isAlive() && win.getBounds().height === WINDOW_SIZE.expanded.height;
}

function clamp(value, min, max) {
  if (min > max) return min;
  return Math.min(Math.max(value, min), max);
}

function createWindow() {
  win = new BrowserWindow({
    width: WINDOW_SIZE.collapsed.width,
    height: WINDOW_SIZE.collapsed.height,
    transparent: true,
    frame: false,
    resizable: false,
    maximizable: false,
    fullscreenable: false,
    alwaysOnTop: true,
    hasShadow: false,
    backgroundColor: '#00000000',
    webPreferences: {
      nodeIntegration: true,
      contextIsolation: false,
      spellcheck: false,
      backgroundThrottling: false
    }
  });

  win.setAlwaysOnTop(true, 'floating');
  win.loadFile('index.html');

  // 只在需要调试时打开，避免日常使用弹窗
  if (DEBUG) {
    win.webContents.openDevTools({ mode: 'detach' });
  }

  win.on('closed', () => {
    win = null;
  });
}

// ================= 拖动桌宠（前端按住头像时按帧发送增量）=================
ipcMain.on('move-window', (event, payload = {}) => {
  if (!isAlive()) return;

  const dx = Math.round(Number(payload.dx) || 0);
  const dy = Math.round(Number(payload.dy) || 0);
  if (!dx && !dy) return;

  if (isExpandedNow()) draggedWhileExpanded = true;

  const bounds = win.getBounds();
  const display = screen.getDisplayMatching(bounds);
  const area = display.workArea;

  const nextX = clamp(
    bounds.x + dx,
    area.x - bounds.width + KEEP_VISIBLE_PX,
    area.x + area.width - KEEP_VISIBLE_PX
  );
  const nextY = clamp(
    bounds.y + dy,
    area.y - bounds.height + KEEP_VISIBLE_PX,
    area.y + area.height - KEEP_VISIBLE_PX
  );

  win.setPosition(Math.round(nextX), Math.round(nextY));
});

// ================= 展开 / 收起窗口（保持水平居中，纵向按方向偏移）=================
ipcMain.on('resize-window', (event, payload = {}) => {
  if (!isAlive()) return;

  const width = Math.round(Number(payload.width));
  const height = Math.round(Number(payload.height));
  if (!(width > 0) || !(height > 0)) return;

  const bounds = win.getBounds();

  // 幂等：尺寸没变就直接返回，避免反复 toggle 造成位置漂移
  if (bounds.width === width && bounds.height === height) return;

  const expand = payload.dir ? payload.dir === 'expand' : width > bounds.width;

  let x;
  let y;

  if (expand) {
    expandedFrom = { x: bounds.x, y: bounds.y };
    draggedWhileExpanded = false;
    x = Math.round(bounds.x + (bounds.width - width) / 2);
    y = bounds.y - BREATH_PX;
  } else if (expandedFrom && !draggedWhileExpanded) {
    // 收起：精确回到展开前的位置（即使展开时被屏幕边界夹过，也不残留偏移）
    x = expandedFrom.x;
    y = expandedFrom.y;
    expandedFrom = null;
  } else {
    x = Math.round(bounds.x + (bounds.width - width) / 2);
    y = bounds.y + BREATH_PX;
    expandedFrom = null;
  }

  const display = screen.getDisplayMatching({ x, y, width, height });
  const area = display.workArea;
  x = clamp(x, area.x, area.x + area.width - width);
  y = clamp(y, area.y, area.y + area.height - height);

  win.setBounds({ x, y, width, height });
});

// ================= 生命周期 =================
const gotSingleInstanceLock = app.requestSingleInstanceLock();

if (!gotSingleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (isAlive()) {
      if (win.isMinimized()) win.restore();
      win.show();
      win.focus();
    }
  });

  app.whenReady()
    .then(createWindow)
    .catch((err) => {
      console.error('窗口创建失败:', err);
      app.quit();
    });

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });

  app.on('window-all-closed', () => {
    app.quit();
  });
}
