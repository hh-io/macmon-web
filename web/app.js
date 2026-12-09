"use strict";

// 按时间而不是点数裁剪：页面隐藏期间不采样，按点数留下的旧数据会把 x 轴拉长到断档之前，
// 新数据被挤到最右边。也让窗口和"最近 5 分钟"的文案在任意 --interval 下都对得上。
const HISTORY_SECONDS = 300;
// 超过这个间隔没数据（页面隐藏、断线）就在曲线上断开，而不是画一条假的连线。
const GAP_SECONDS = 3;
const GB = 1024 ** 3;
const NUM_EASE_MS = 650;
// rAF 跟随显示器刷新率（165Hz 屏上约 160 次/秒），每次改文本都要重排重绘；数字滚动 30fps 已足够顺滑。
const NUM_FRAME_MS = 1000 / 30;
// 与服务端 SSE 的 retry: 3000 保持一致。
const RECONNECT_MS = 3000;
const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");

const FMT = {
  int: (v) => Math.round(v).toString(),
  pct: (v) => Math.round(v * 100).toString(),
  w: (v) => (v >= 10 ? v.toFixed(1) : v.toFixed(2)),
  temp: (v) => v.toFixed(1),
  gb: (v) => (v / GB).toFixed(1),
  ghz: (v) => (v / 1000).toFixed(2),
  rate: (v) => scaleBytes(v, ["B/s", "KB/s", "MB/s", "GB/s"]),
  bytes: (v) => scaleBytes(v, ["B", "KB", "MB", "GB", "TB"]),
};

// 满 1000 就进位而不是 1024：否则会出现 "1010 KB/s" 这种四位数，撑宽数字栏。
function scaleBytes(v, units) {
  let i = 0;
  while (v >= 1000 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v >= 100 || i === 0 ? v.toFixed(0) : v.toFixed(1)} ${units[i]}`;
}

const I18N = {
  zh: {
    title: "macmon · 性能监控",
    "status.live": "实时",
    "status.connecting": "连接中",
    "status.reconnecting": "重连中",
    "status.paused": "已暂停",
    "status.error": "错误",
    sysPower: "整机功耗",
    powerBreakdown: "功耗构成",
    chip: "芯片",
    adapter: "适配器",
    system: "整机",
    sysOverChip: "整机 ─ 芯片 ┄",
    cpuCores: "CPU 核心",
    coreHeat: "占用",
    nCores: (n) => `${n} 核`,
    "tier.E": "能效核心",
    "tier.P": "性能核心",
    "tier.S": "超级核心",
    "tier._": "CPU 核心",
    tierOther: (l) => `${l} 核心`,
    memory: "内存",
    memUsed: "已用内存",
    memPressure: "内存压力",
    pressure: (p) => `压力 ${p}%`,
    pressureLevels: ["正常", "警告", "严重"],
    notInUse: "未使用",
    gpuMem: "GPU 内存 · 使用 / 分配",
    temperature: "温度",
    tempAvg: (v) => `5 分钟均值 ${v} °C`,
    tempDelta: (min, d) => `较 ${min} 分钟前 ${d} °C`,
    other: "其余",
    dcs: "内存控制",
    media: "媒体引擎",
    display: "显示屏",
    chipOther: "芯片其他",
    offChip: "芯片外",
    chargingPower: (w) => `充 +${w} W`,
    scaledPct: (p) => `等效 ${p}%`,
    network: "网络",
    download: "下载",
    upload: "上传",
    disk: "磁盘",
    read: "读取",
    write: "写入",
    peak: "峰值",
    windowTotal: "近 5 分钟累计",
    thermals: "散热",
    cpuTemp: "CPU 温度",
    gpuTemp: "GPU 温度",
    fan: (n) => `风扇 ${n}`,
    gpuCores: (n) => `${n} 核 GPU`,
    battery: (p, charging, plugged) => `电池 ${p}%${charging ? " · 充电中" : plugged ? " · 已插电" : ""}`,
    uptime: (d, h, m) => (d > 0 ? `已运行 ${d} 天 ${h} 小时` : h > 0 ? `已运行 ${h} 小时 ${m} 分` : `已运行 ${m} 分`),
    footerSource: "数据来自",
    footerPause: "页面隐藏时暂停采样",
    errTitle: "无法获取 macmon 数据，正在重试…",
    parseErr: (msg) => `数据解析失败：${msg}`,
    switchLang: "Switch to English",
    "theme.system": "主题：跟随系统",
    "theme.light": "主题：浅色",
    "theme.dark": "主题：深色",
    latency: "网络延迟",
    "lat.avg": "平均",
    "lat.p95": "P95",
    "lat.jitter": "抖动",
    "lat.peak": "峰值",
    "lat.range": "最小–峰值",
    "lat.loss": "丢包",
    "lat.trend": "趋势",
    "lat.direct": "直连",
    "lat.tls": "TLS",
    "lat.directTip": "绕过代理，直接测 TCP 握手",
    "lat.directErrTip": (err) => `无可用物理网卡：${err}`,
    "lat.tlsTip": "经系统路由（含代理），测 TLS 握手",
    "lat.resolvedIP": (ip) => `解析 IP：${ip}`,
    "lat.lastErr": (time, err) => `最近失败 (${time})：${err}`,
    "lat.s.ok": "正常",
    "lat.s.warn": "不稳",
    "lat.s.down": "中断",
    "lat.s.none": "无数据",
    "lat.timeout": "超时",
    "lat.empty": "这段时间没有数据",
    "lat.bucketLoss": (time, pct) => `${time} · 丢包 ${pct}`,
    "lat.bucketNone": (time) => `${time} · 无数据`,
    latHint: (sec, n) => `每 ${sec >= 60 ? `${Math.round(sec / 60)} 分钟` : `${sec} 秒`}探测 · ${n} 次取中位数`,
    "lat.stepHint": (sec) => `图上每点合并 ${sec >= 3600 ? `${sec / 3600} 小时` : `${sec / 60} 分钟`}`,
    "lat.dragHint": "在图上拖动选择时间段放大 · 双击还原",
    "lat.prev": "往前",
    "lat.next": "往后",
    "lat.reset": "退出放大",
    latErr: (msg) => `延迟数据加载失败：${msg}`,
  },
  en: {
    title: "macmon · System Monitor",
    "status.live": "Live",
    "status.connecting": "Connecting",
    "status.reconnecting": "Reconnecting",
    "status.paused": "Paused",
    "status.error": "Error",
    sysPower: "System Power",
    powerBreakdown: "Power Breakdown",
    chip: "chip",
    adapter: "Adapter",
    system: "system",
    sysOverChip: "System ─ Chip ┄",
    cpuCores: "CPU Cores",
    coreHeat: "Load",
    nCores: (n) => `${n} ${n === 1 ? "core" : "cores"}`,
    "tier.E": "Efficiency Cores",
    "tier.P": "Performance Cores",
    "tier.S": "Super Cores",
    "tier._": "CPU Cores",
    tierOther: (l) => `${l} Cores`,
    memory: "Memory",
    memUsed: "Memory Used",
    memPressure: "Memory Pressure",
    pressure: (p) => `Pressure ${p}%`,
    pressureLevels: ["Normal", "Warning", "Critical"],
    notInUse: "Not in use",
    gpuMem: "GPU Memory · In use / Allocated",
    temperature: "Temperature",
    tempAvg: (v) => `5-min avg ${v} °C`,
    tempDelta: (min, d) => `${d} °C vs ${min} min ago`,
    other: "Other",
    dcs: "Mem Ctrl",
    media: "Media",
    display: "Display",
    chipOther: "Chip other",
    offChip: "Off-chip",
    chargingPower: (w) => `+${w} W`,
    scaledPct: (p) => `${p}% eff`,
    network: "Network",
    download: "Download",
    upload: "Upload",
    disk: "Disk",
    read: "Read",
    write: "Write",
    peak: "Peak",
    windowTotal: "Last 5 min total",
    thermals: "Thermals",
    cpuTemp: "CPU Temp",
    gpuTemp: "GPU Temp",
    fan: (n) => `Fan ${n}`,
    gpuCores: (n) => `${n}-core GPU`,
    battery: (p, charging, plugged) => `Battery ${p}%${charging ? " · Charging" : plugged ? " · Plugged in" : ""}`,
    uptime: (d, h, m) => (d > 0 ? `Up ${d}d ${h}h` : h > 0 ? `Up ${h}h ${m}m` : `Up ${m}m`),
    footerSource: "Data from",
    footerPause: "Sampling pauses while the page is hidden",
    errTitle: "Can't read macmon data, retrying…",
    parseErr: (msg) => `Failed to parse data: ${msg}`,
    switchLang: "切换到中文",
    "theme.system": "Theme: System",
    "theme.light": "Theme: Light",
    "theme.dark": "Theme: Dark",
    latency: "Latency",
    "lat.avg": "Avg",
    "lat.p95": "P95",
    "lat.jitter": "Jitter",
    "lat.peak": "Peak",
    "lat.range": "Min–Peak",
    "lat.loss": "Loss",
    "lat.trend": "Trend",
    "lat.direct": "Direct",
    "lat.tls": "TLS",
    "lat.directTip": "TCP handshake, bypassing proxies",
    "lat.directErrTip": (err) => `No physical link: ${err}`,
    "lat.tlsTip": "TLS handshake via system routing (incl. proxies)",
    "lat.resolvedIP": (ip) => `Resolved IP: ${ip}`,
    "lat.lastErr": (time, err) => `Last error (${time}): ${err}`,
    "lat.s.ok": "OK",
    "lat.s.warn": "Unstable",
    "lat.s.down": "Down",
    "lat.s.none": "No data",
    "lat.timeout": "Timeout",
    "lat.empty": "No data in this range",
    "lat.bucketLoss": (time, pct) => `${time} · loss ${pct}`,
    "lat.bucketNone": (time) => `${time} · no data`,
    latHint: (sec, n) => `Every ${sec >= 60 ? `${Math.round(sec / 60)} min` : `${sec} s`} · median of ${n}`,
    "lat.stepHint": (sec) => `${sec >= 3600 ? `${sec / 3600} h` : `${sec / 60} min`} per point`,
    "lat.dragHint": "Drag across the chart to zoom · double-click to reset",
    "lat.prev": "Earlier",
    "lat.next": "Later",
    "lat.reset": "Exit zoom",
    latErr: (msg) => `Failed to load latency data: ${msg}`,
  },
};

const THEMES = ["system", "light", "dark"];
const darkScheme = window.matchMedia("(prefers-color-scheme: dark)");

// 隐私模式或禁用站点数据时 localStorage 会抛异常；偏好只是锦上添花，读写失败就退回默认值。
function loadPref(key) {
  try {
    return localStorage.getItem(`macmon-${key}`);
  } catch {
    return null;
  }
}

function savePref(key, value) {
  try {
    localStorage.setItem(`macmon-${key}`, value);
  } catch {
    // 存不下只影响下次打开时的默认值，不影响当前页面。
  }
}

function initialLang() {
  const saved = loadPref("lang");
  if (saved in I18N) return saved;
  return navigator.language?.toLowerCase().startsWith("zh") ? "zh" : "en";
}

// 与 index.html 头部脚本的解析规则保持一致。
function resolveTheme(theme) {
  if (theme === "light" || theme === "dark") return theme;
  return darkScheme.matches ? "dark" : "light";
}

// 标签页图标跟着页面主题换，而不是在 SVG 里用 prefers-color-scheme：那只看系统设置，用户手动切主题时会对不上。
// 与 index.html 头部脚本保持一致。
function setTheme(resolved) {
  document.documentElement.dataset.theme = resolved;
  const icon = document.querySelector('link[rel="icon"]');
  if (icon) icon.href = resolved === "light" ? "favicon-light.svg" : "favicon.svg";
}

// 历史数据和图表实例放在 Alpine 响应式系统之外：每秒变更几百个点，代理化纯属浪费。
const hist = {
  t: [],
  cpu: [],
  gpu: [],
  mem: [],
  temp: [],
  chip: [],
  sys: [],
  netIn: [],
  netOut: [],
  diskR: [],
  diskW: [],
  // 以下几列不画图，只供悬停迷你图时卡片下方的频率、功耗、内存用量和大数字显示同一时刻的值。
  tierFreq: [],
  cpuPow: [],
  cpuEff: [],
  gpuFreq: [],
  gpuPow: [],
  gpuEff: [],
  memUsed: [],
  memTotal: [],
  memPress: [],
};
const charts = [];

// 每个核心最近 60 个点的利用率，用来画核心卡片里的迷你曲线。
const CORE_POINTS = 60;
const coreHist = new Map();
let coreLastT = null;

// 曲线固定 60 个槽位、右对齐：新数据从右侧进入，未满时左边留空，而不是把少量点拉伸铺满。
function corePath(values) {
  const step = 60 / (CORE_POINTS - 1);
  const x0 = (CORE_POINTS - values.length) * step;
  const pts = values.map((v, i) => `${(x0 + i * step).toFixed(2)},${(31 - Math.min(1, Math.max(0, v)) * 29).toFixed(2)}`);
  const line = `M${pts.join("L")}`;
  return { line, area: `${line}L60,32L${x0.toFixed(2)},32Z` };
}

// Ultra 芯片有两个 die，macmon 的 core_id 在每个 die 内都从 0 开始，所以 key 必须带上 die_id。
const coreKey = (tier, core) => `${tier.label}-${core.die_id ?? 0}-${core.core_id}`;

// 每簇汇总利用率的历史与单核共用一个 Map，key 加前缀和单核区分。
const tierKey = (tier) => `tier-${tier.label}`;

// 单核格子的最小宽度，由格子第一行「P10 100%」决定（10px 编号 + 14px 收紧字距的百分比 + 左右 6px 内边距和边框），
// 紧凑模式同样有这一行，所以共用一个值。67 正好让 1280 宽页面上 3 列的 CPU 卡一行放下 12 格（M4 Max 的 P 簇）。
const CORE_CELL_MIN_PX = 67;
// 与模板里格子的 gap-1.5、簇之间的 gap-x-5、行首 die 标签的 w-6 + gap-1.5 对应。
const CORE_GAP_PX = 6;
const CORE_TIER_GAP_PX = 20;
const CORE_DIE_LABEL_PX = 30;
// 簇标题带「/ 最高频率」时在一行内放下所需的宽度（英文的簇名更长）；更窄时省掉这一段，再不够就截断簇名。
const CORE_TIER_HEAD_PX = { zh: 300, en: 390 };
// CPU 卡片内容宽度低于这个值（手机）时切到紧凑模式：每个核都画曲线会让卡片很高。
const CORE_COMPACT_BELOW_PX = 480;
// 核心总数超过它时 CPU 卡独占一行并切紧凑：32 条单核曲线会让卡片高到六七百像素。多 die（Ultra）不论核数都这样处理，见 manyCores。
const CORE_MANY = 20;

function pushCorePoint(key, v, paths) {
  let arr = coreHist.get(key);
  if (!arr) coreHist.set(key, (arr = []));
  arr.push(v);
  if (arr.length > CORE_POINTS) arr.shift();
  paths[key] = corePath(arr);
}

// 时间戳不晚于已有数据时：回放帧或重连时的重复帧直接丢弃；实时帧倒退超过 GAP_SECONDS 视为系统时钟被往回调，
// 返回 true 让调用方清空历史重新开始，否则在时钟追上之前所有帧都会被丢掉，曲线一直冻结。
// 回放帧不做这个判断：EventSource 自动重连沿用旧的 since，回放里会带着一段前端已有的旧帧。
function clockWentBack(t, last, replay) {
  return !replay && last - t > GAP_SECONDS;
}

// 与后端 historyFrame 对应：timestamp 缺失或格式异常时，实时帧退回当前时间，避免 NaN 污染时间轴和窗口裁剪；
// 回放帧无合法时间戳时直接跳过，免得把历史帧堆在当前时刻。
function parseFrameTime(m, replay) {
  const t = Date.parse(m.timestamp) / 1000;
  if (Number.isFinite(t)) return t;
  return replay ? null : Date.now() / 1000;
}

function updateCorePaths(m, replay = false) {
  // 迷你图没有断点表示法，断档（页面隐藏、断线）后直接重新开始，避免把相隔很久的两段画成相邻点。
  const t = parseFrameTime(m, replay);
  if (t == null) return null;
  if (coreLastT != null && t <= coreLastT) {
    if (!clockWentBack(t, coreLastT, replay)) return null;
    coreHist.clear();
  } else if (coreLastT != null && t - coreLastT > GAP_SECONDS) coreHist.clear();
  coreLastT = t;
  const paths = {};
  for (const tier of m.cpu_tiers ?? []) {
    pushCorePoint(tierKey(tier), tier.active_ratio, paths);
    for (const core of tier.cores) pushCorePoint(coreKey(tier, core), core.active_ratio, paths);
  }
  return paths;
}

function pushHistory(m, replay = false) {
  const t = parseFrameTime(m, replay);
  if (t == null) return false;
  let last = hist.t[hist.t.length - 1];
  if (last != null && t <= last) {
    if (!clockWentBack(t, last, replay)) return false;
    for (const k in hist) hist[k].length = 0;
    last = undefined;
  }
  if (last != null && t - last > GAP_SECONDS) {
    for (const k in hist) hist[k].push(k === "t" ? last + 0.001 : null);
  }
  hist.t.push(t);
  hist.cpu.push(m.cpu_active_ratio * 100);
  hist.gpu.push(m.gpu_active_ratio * 100);
  hist.mem.push(m.memory?.ram_total > 0 ? (m.memory.ram_usage / m.memory.ram_total) * 100 : null);
  hist.temp.push(m.temp?.cpu_temp_avg ?? null);
  hist.chip.push(m.chip_power);
  hist.sys.push(m.sys_power);
  hist.netIn.push(m.net_in);
  hist.netOut.push(m.net_out);
  hist.diskR.push(m.disk_read);
  hist.diskW.push(m.disk_write);
  hist.tierFreq.push((m.cpu_tiers ?? []).map((tier) => [tier.label, tier.freq_mhz]));
  hist.cpuPow.push(m.cpu_power);
  hist.cpuEff.push(m.cpu_scaled_ratio);
  hist.gpuFreq.push(m.gpu_freq_mhz);
  hist.gpuPow.push(m.gpu_power);
  hist.gpuEff.push(m.gpu_scaled_ratio);
  hist.memUsed.push(m.memory?.ram_usage);
  hist.memTotal.push(m.memory?.ram_total);
  hist.memPress.push(m.memory?.pressure_percent);
  // 裁掉窗口外的点；开头若剩下断档标记（null）也一并去掉，免得左端留一截空白。
  while (hist.t.length > 1 && (hist.t[0] < t - HISTORY_SECONDS || hist.cpu[0] == null)) {
    for (const k in hist) hist[k].shift();
  }
  return true;
}

function cssVar(name) {
  return getComputedStyle(document.documentElement).getPropertyValue(`--${name}`).trim();
}

function withAlpha(hex, a) {
  const n = parseInt(hex.slice(1), 16);
  return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${a})`;
}

function gradientFill(color, top) {
  return (u) => {
    const g = u.ctx.createLinearGradient(0, u.bbox.top, 0, u.bbox.top + u.bbox.height);
    g.addColorStop(0, withAlpha(color, top));
    g.addColorStop(1, withAlpha(color, 0));
    return g;
  };
}

// 无坐标轴的迷你曲线（顶栏功耗、指标卡）；支持悬停读取历史时刻数值。
function makeChart(el, { series, data, range, onHover }) {
  const opts = {
    width: el.clientWidth || 300,
    height: el.clientHeight || 64,
    padding: [4, 0, 2, 0],
    legend: { show: false },
    cursor: { y: false, drag: { x: false, y: false }, points: { size: 5 } },
    scales: { x: { time: true }, y: { range } },
    axes: [{ show: false }, { show: false }],
    series: [
      {},
      ...series.map((s) => {
        const color = cssVar(s.color);
        return {
          stroke: s.alpha ? withAlpha(color, s.alpha) : color,
          width: s.width ?? 2,
          dash: s.dash,
          fill: s.fill ? gradientFill(color, s.fill) : undefined,
          points: { show: false },
          paths: uPlot.paths.spline(),
        };
      }),
    ],
    hooks: onHover
      ? {
          setCursor: [
            (u) => {
              const { idx, left } = u.cursor;
              onHover(idx != null && left >= 0 && hist.t[idx] != null ? idx : null);
            },
          ],
        }
      : undefined,
  };
  mountChart(el, opts, data, onHover);
}

// uPlot 只听 mouse 事件：触屏点一下后浏览器补发的兼容 mousemove 会把光标留在图上，
// 而 mouseleave 要等下一次点击才来，之后滚动页面时卡片会一直停在那一刻的历史值。
// 在别处开始触摸时把光标移出绘图区，setCursor 钩子随之把悬停状态清掉。
function clearSparkCursors(target) {
  for (const c of charts) {
    if (c.u.cursor.left >= 0 && !c.u.root.contains(target)) c.u.setCursor({ left: -10, top: -10 });
  }
}

function mountChart(el, opts, data, onHover) {
  const u = new uPlot(opts, data(), el);
  if (onHover) u.over.addEventListener("pointerleave", () => onHover(null));
  let pending = 0;
  const ro = new ResizeObserver(() => {
    // 放到下一帧再改尺寸：在 RO 回调里同步改布局会触发 "ResizeObserver loop" 警告。
    // 尺寸取容器本身（容器高度由 CSS 决定且 overflow:hidden），画布不会反过来撑大容器。
    cancelAnimationFrame(pending);
    pending = requestAnimationFrame(() => {
      if (el.clientWidth > 0 && el.clientHeight > 0) u.setSize({ width: el.clientWidth, height: el.clientHeight });
    });
  });
  ro.observe(el);
  charts.push({ u, ro, data });
}

// 镜像图：第一组在中轴上方、第二组取负画在下方，两半各用一个 scale 独立缩放。
// 下载常比上传大一两个数量级，共用刻度时上传会被压成贴着中轴的一条线；绝对大小看卡片上的数字和峰值。
function makeMirrorChart(el, { colors, floor, data, onHover }) {
  const line = cssVar("line");
  const half = (key, color, below) => {
    const c = cssVar(color);
    return {
      scale: key,
      stroke: c,
      width: 1.5,
      // fillTo 传数字 0 会被 uPlot 当成未设置而退回 scale 最小值，必须用函数。
      fillTo: () => 0,
      fill: (u) => {
        const mid = u.valToPos(0, key, true);
        const edge = below ? u.bbox.top + u.bbox.height : u.bbox.top;
        const g = u.ctx.createLinearGradient(0, edge, 0, mid);
        g.addColorStop(0, withAlpha(c, 0.3));
        g.addColorStop(1, withAlpha(c, 0.04));
        return g;
      },
      points: { show: false },
      paths: uPlot.paths.spline(),
    };
  };
  // 对称区间让 0 恰好落在正中；留 15% 余量，峰值不顶到边缘。
  const sym = (m) => {
    const r = Math.max(m, floor) * 1.15;
    return [-r, r];
  };
  const opts = {
    width: el.clientWidth || 300,
    height: el.clientHeight || 80,
    padding: [2, 0, 2, 0],
    legend: { show: false },
    cursor: { y: false, drag: { x: false, y: false }, points: { size: 5 } },
    scales: {
      x: { time: true },
      a: { range: (_, _min, max) => sym(max ?? 0) },
      b: { range: (_, min) => sym(-(min ?? 0)) },
    },
    axes: [{ show: false }, { show: false, scale: "a" }],
    series: [{}, half("a", colors[0], false), half("b", colors[1], true)],
    hooks: {
      draw: [
        (u) => {
          const { ctx, bbox } = u;
          const y = Math.round(u.valToPos(0, "a", true)) + 0.5;
          ctx.save();
          ctx.strokeStyle = line;
          ctx.lineWidth = devicePixelRatio;
          ctx.beginPath();
          ctx.moveTo(bbox.left, y);
          ctx.lineTo(bbox.left + bbox.width, y);
          ctx.stroke();
          ctx.restore();
        },
      ],
      ...(onHover
        ? {
            setCursor: [
              (u) => {
                const { idx, left } = u.cursor;
                onHover(idx != null && left >= 0 && hist.t[idx] != null ? idx : null);
              },
            ],
          }
        : {}),
    },
  };
  mountChart(
    el,
    opts,
    () => {
      const [t, a, b] = data();
      return [t, a, b.map((v) => (v == null ? null : -v))];
    },
    onHover,
  );
}

// 窗口内峰值和累计量。累计按"速率 × 与上一个点的间隔"积分：每帧速率是上一个采样周期的平均值。
// 窗口第一个点和断档后的第一个点不知道对应多长的周期，宁可少算这一帧也不猜间隔。
function ioWindowStats() {
  const out = {};
  for (const k of ["netIn", "netOut", "diskR", "diskW"]) {
    const v = hist[k];
    let peak = null;
    let total = 0;
    for (let i = 0; i < v.length; i++) {
      if (v[i] == null) continue;
      if (peak == null || v[i] > peak) peak = v[i];
      if (i > 0 && v[i - 1] != null) total += v[i] * (hist.t[i] - hist.t[i - 1]);
    }
    out[k] = peak == null ? null : { peak, total };
  }
  return out;
}

// 指标卡和顶栏用到的窗口统计：峰值、温度均值和窗口首尾的变化。
function kpiWindowStats() {
  const out = {};
  for (const k of ["cpu", "gpu", "mem", "temp", "sys"]) {
    const v = hist[k];
    let peak = null;
    let sum = 0;
    let n = 0;
    let first = null;
    let firstT = null;
    let last = null;
    let lastT = null;
    for (let i = 0; i < v.length; i++) {
      if (v[i] == null) continue;
      if (peak == null || v[i] > peak) peak = v[i];
      sum += v[i];
      n++;
      if (first == null) {
        first = v[i];
        firstT = hist.t[i];
      }
      last = v[i];
      lastT = hist.t[i];
    }
    out[k] = n ? { peak, avg: sum / n, delta: last - first, span: lastT - firstT } : null;
  }
  return out;
}

// 稀疏线 y 轴从 0 开始，并留出一点顶部空间；全 0 时给个最小值，避免一条贴底的线乱跳。
const sparkRange = (floor) => (_, _min, max) => [0, Math.max((max ?? 0) * 1.2, floor)];

function buildCharts(root, onSparkHover) {
  for (const c of charts) {
    c.ro.disconnect();
    c.u.destroy();
  }
  charts.length = 0;

  const hover = (key) => (idx) => onSparkHover(key, idx);

  // 整机实线、芯片虚线，同一个颜色：和旁边的整机功耗大数字是一回事，不再用灰色画整机。
  makeChart(root.querySelector("[x-ref=powerChart]"), {
    range: sparkRange(1),
    series: [
      { color: "power", fill: 0.22, width: 1.5 },
      { color: "power", width: 1.25, dash: [3, 3], alpha: 0.6 },
    ],
    data: () => [hist.t, hist.sys, hist.chip],
    onHover: hover("power"),
  });
  // 温度量程固定在常见区间：按数据自适应会把 1 °C 的波动放大成满屏起伏，和利用率曲线的读法不一致。
  const kpis = [
    ["cpu", "cpu", [0, 100]],
    ["gpu", "gpu", [0, 100]],
    ["mem", "mem", [0, 100]],
    ["temp", "temp", (_, _min, max) => [30, Math.max(100, max ?? 0)]],
  ];
  for (const [key, color, range] of kpis) {
    makeChart(root.querySelector(`[data-spark=kpi-${key}]`), {
      range,
      series: [{ color, fill: 0.25, width: 1.5 }],
      data: () => [hist.t, hist[key]],
      onHover: hover(key),
    });
  }
  // 上半区放上传 / 写入（发出），下半区放下载 / 读取（接收），和 ↑ ↓ 箭头的习惯含义一致。
  makeMirrorChart(root.querySelector("[data-spark=net]"), {
    colors: ["ane", "cpu"],
    floor: 1024,
    data: () => [hist.t, hist.netOut, hist.netIn],
    onHover: hover("net"),
  });
  makeMirrorChart(root.querySelector("[data-spark=disk]"), {
    colors: ["power", "mem"],
    floor: 1024,
    data: () => [hist.t, hist.diskW, hist.diskR],
    onHover: hover("disk"),
  });
}

function refreshCharts() {
  for (const c of charts) c.u.setData(c.data());
}

// 延迟历史：按钮文案 -> 服务端 range 参数（Go duration 不支持 d）和窗口秒数。
const LAT_RANGES = {
  "1h": { q: "1h", sec: 3600 },
  "6h": { q: "6h", sec: 6 * 3600 },
  "24h": { q: "24h", sec: 86400 },
  "7d": { q: "168h", sec: 7 * 86400 },
  "30d": { q: "720h", sec: 30 * 86400 },
};
// 不用 mem / power / temp：它们是状态条和状态标签的绿黄红，曲线再用会被误读成状态。
const LAT_COLORS = ["cpu", "gpu", "ane", "ecpu", "mcpu", "sys"];
const LAT_BUCKETS = 40;
const LAT_STATE_COLOR = { ok: "mem", warn: "power", down: "temp" };
// 与 macmon 帧一样放在 Alpine 之外：7 天 × 每分钟一个点，代理化会很慢。
// summary 在拉取时算好：悬停时 latRows 每次 mousemove 都会重算，不能每次都遍历上万个点。
// step 是每个点代表的秒数：窗口长时服务端会分桶聚合，等于 interval 表示原始数据。
// trendHalf 是当前趋势线滑动窗口的半宽（点数），0 表示不平滑。
const lat = { interval: 60, count: 5, keep: 0, step: 60, from: 0, to: 0, physIface: "", physErr: "", t: [], gaps: [], series: [], summary: [], trendHalf: 0 };
const latCharts = [];
// 拖选期间不弹气泡：放在 Alpine 之外，pointermove 时读写不触发响应式。
let latBrushing = false;

const pad2 = (n) => String(n).padStart(2, "0");
const fmtPct = (r) => (r == null ? "—" : `${(r * 100).toFixed(r > 0 && r < 0.01 ? 2 : r >= 0.1 ? 0 : 1)}%`);
const fmtMdHm = (ts) => {
  const d = new Date(ts * 1000);
  return `${pad2(d.getMonth() + 1)}/${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
};
const fmtHm = (ts) => {
  const d = new Date(ts * 1000);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
};
const fmtHms = (ts) => {
  const d = new Date(ts * 1000);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
};
// 同一天只写一次日期：「11/18 03:00 – 09:00」比两个完整时间好读。
const fmtTimeRange = (a, b) =>
  `${fmtMdHm(a)} – ${new Date(a * 1000).toDateString() === new Date(b * 1000).toDateString() ? fmtHm(b) : fmtMdHm(b)}`;
// 与范围按钮（1h / 7d）同一种写法，中英文通用。
const fmtSpan = (sec) => {
  const m = Math.round(sec / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  const d = Math.floor(h / 24);
  if (d > 0) return h % 24 ? `${d}d ${h % 24}h` : `${d}d`;
  return m % 60 ? `${h}h ${m % 60}m` : `${h}h`;
};
// 一个点覆盖的探测次数不多于一轮时按次数显示（2/5），聚合后的点按比例显示。
const fmtLoss = (lost, n) => (n <= lat.count ? `${lost}/${n}` : fmtPct(lost / n));

// 丢包比例 -> 状态。单轮：全丢算中断、丢了一部分算不稳。
// 聚合的一段时间里偶尔丢一次很正常（180 次丢 1 次也才 0.6%），所以低于 2% 仍算正常，否则状态条一片黄。
function lossState(lost, total) {
  if (total <= 0) return null;
  const r = lost / total;
  if (r === 0 || (total > lat.count && r < 0.02)) return "ok";
  return r >= (total > lat.count ? 0.2 : 1) ? "down" : "warn";
}

// 平均 / P95 / 抖动 / 丢包用服务端拿原始数据算好的值：图上的点可能是聚合过的，拿它们再算会把波动抹平。
// 状态条按图上的点分段统计即可，每个点自带探测总数（n），聚合与否都能直接相加。
function summarize(s) {
  const buckets = Array.from({ length: LAT_BUCKETS }, () => ({ lost: 0, total: 0 }));
  const span = lat.to - lat.from;
  for (let i = 0; i < lat.t.length; i++) {
    if (s.lost[i] == null) continue;
    const b = Math.floor(((lat.t[i] - lat.from) / span) * LAT_BUCKETS);
    if (b >= 0 && b < LAT_BUCKETS) {
      buckets[b].lost += s.lost[i];
      buckets[b].total += s.n[i];
    }
  }
  const st = s.stats;
  return {
    avg: st.avg,
    p95: st.p95,
    jitter: st.jitter,
    loss: st.loss,
    last: st.last,
    lastState: st.lastN ? lossState(st.lastLost, st.lastN) : null,
    buckets: buckets.map((b, i) => ({ state: lossState(b.lost, b.total), loss: b.total ? b.lost / b.total : null, t: lat.from + ((i + 0.5) * span) / LAT_BUCKETS })),
  };
}

// sorted 须已升序；线性插值，样本少时也不会跳到相邻的值上。
function quantile(sorted, p) {
  const i = (sorted.length - 1) * p;
  const lo = Math.floor(i);
  return sorted[lo] + (sorted[Math.ceil(i)] - sorted[lo]) * (i - lo);
}

// 合盖睡眠、服务停机期间没有探测，超过 2.5 个点距就插一个空点让曲线断开，并记下位置供 drawGapBridges 补虚线。
function setLatency(resp) {
  const gap = resp.step * 2.5;
  const t = [];
  const gaps = [];
  // trend 先给空数组：目标增减时旧图要到 $nextTick 才重建，期间的重绘会读到还没算趋势的新 series。
  const series = resp.series.map((s) => ({
    id: s.id,
    name: s.name,
    mode: s.mode,
    ip: s.ip || "",
    lastErr: s.lastErr || "",
    lastErrAt: s.lastErrAt || 0,
    stats: s.stats,
    p50: [],
    min: [],
    max: [],
    lost: [],
    n: [],
    trend: [],
    p1: null,
    p99: null,
    med: null,
    tlo: null,
    thi: null,
  }));
  resp.t.forEach((ts, i) => {
    if (t.length && ts - t[t.length - 1] > gap) {
      gaps.push(t.length);
      t.push(t[t.length - 1] + 1);
      for (const s of series) {
        s.p50.push(null);
        s.min.push(null);
        s.max.push(null);
        s.lost.push(null);
        s.n.push(null);
      }
    }
    t.push(ts);
    resp.series.forEach((src, si) => {
      series[si].p50.push(src.p50[i]);
      series[si].min.push(src.min?.[i] ?? null);
      series[si].max.push(src.max[i]);
      series[si].lost.push(src.lost[i]);
      series[si].n.push(src.n[i]);
    });
  });
  // 量程按 P1–P99 定，不按最小 / 最大值：一次 5 ms 的尖峰不该把 1 ms 的基线压到行底。
  for (const s of series) {
    const sorted = s.p50.filter((v) => v != null).sort((a, b) => a - b);
    if (!sorted.length) continue;
    s.p1 = quantile(sorted, 0.01);
    s.p99 = quantile(sorted, 0.99);
    s.med = quantile(sorted, 0.5);
  }
  const ids = (a) => a.map((s) => s.id).join();
  const changed = ids(series) !== ids(lat.series);
  // x 轴固定为服务端返回的窗口而不是数据范围：数据刚开始积累时一眼能看出只有最近一小段；
  // 窗口已被裁到保留期内，-probe-keep 比所选范围短时左边不会空出一大段像是监控中断。
  Object.assign(lat, {
    interval: resp.interval,
    count: resp.count,
    keep: resp.keep,
    step: resp.step,
    from: resp.from,
    to: resp.to,
    physIface: resp.physIface || "",
    physErr: resp.physErr || "",
    t,
    gaps,
    series,
  });
  lat.summary = series.map(summarize);
  return changed;
}

// 每个趋势点大约覆盖这么多像素。点距超过约 TREND_PX 像素时半宽为 0，即不平滑，放大后自然回到原始数据。
const TREND_PX = 5;
// 绘图区宽度要扣掉 y 轴和左右边距，与 buildLatCharts 里的 axes size / padding 一致。
// 右边距为 0：绘图区右缘与容器对齐，页面画的状态条和时间轴只需左边让出 y 轴宽度。
const LAT_Y_AXIS_W = 48;
const LAT_PAD = [6, 0, 6, 0];

// width 是整张图的宽度（容器宽度），这里换算成绘图区宽度再算点密度。
function trendHalf(width) {
  const span = lat.to - lat.from;
  const plotW = width - LAT_Y_AXIS_W - LAT_PAD[1] - LAT_PAD[3];
  if (span <= 0 || plotW <= 0) return 0;
  return Math.round((TREND_PX * span) / (plotW * lat.step) / 2);
}

// 滑动中位数：单次尖峰不会把趋势线拉高，持续的抬升仍会跟上；尖峰本身由垫在下面的原始淡线保留。
// 窗口不跨 null（断档、整轮超时），中断处照样断开。两端只取单侧的半个窗口而不是对称收窄到 0，末端不会退化成原始值重新抖起来；
// 代价是最右边 half 个点会随新数据到来修正一次，但只看过去的单侧窗口会让整条线滞后半个窗口、尖峰也跟着右移。
function rollingMedian(vals, half) {
  if (half < 1) return vals;
  const out = new Array(vals.length).fill(null);
  const buf = [];
  for (let i = 0; i < vals.length; i++) {
    if (vals[i] == null) continue;
    buf.length = 0;
    for (let j = i - 1; j >= i - half && vals[j] != null; j--) buf.push(vals[j]);
    for (let j = i; j <= i + half && vals[j] != null; j++) buf.push(vals[j]);
    buf.sort((a, b) => a - b);
    const m = buf.length >> 1;
    out[i] = buf.length % 2 ? buf[m] : (buf[m - 1] + buf[m]) / 2;
  }
  return out;
}

// 平滑窗口按像素定，所以要传图表宽度；宽度变化导致窗口变化时需要重新调用。
// 顺带记下趋势线的上下限：持续一段时间的拥塞会整段高过 P99，量程要把趋势线整条装下。
function latData(width) {
  lat.trendHalf = trendHalf(width);
  for (const s of lat.series) {
    s.trend = rollingMedian(s.p50, lat.trendHalf);
    s.tlo = s.thi = null;
    for (const v of s.trend) {
      if (v == null) continue;
      if (s.tlo == null || v < s.tlo) s.tlo = v;
      if (s.thi == null || v > s.thi) s.thi = v;
    }
  }
  return [lat.t, ...lat.series.map((s) => s.trend)];
}

// 时间刻度的候选步长，最小 1 分钟：探测本来就是分钟级，秒级刻度格式化后会出现重复的 "05:28"。
const LAT_X_INCRS = [60, 120, 300, 600, 900, 1800, 3600, 7200, 10800, 21600, 43200, 86400, 172800, 345600, 604800];

// 跨度超过一天半时带上日期；午夜只写日期，读起来像分隔线。
function latTickLabel(ts, long) {
  const d = new Date(ts * 1000);
  const hm = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  if (!long) return hm;
  const md = `${pad2(d.getMonth() + 1)}/${pad2(d.getDate())}`;
  return hm === "00:00" ? md : `${md} ${hm}`;
}

// 每行各自的量程，线性刻度：范围取原始值的 P1–P99 并装下整条趋势线，超出的尖峰由 drawSpikes 在顶边标出，不压扁整行。
// 跨度不足最小量程时向两边补齐：网关这类稳定在 1 ms 上下的目标，0.1 ms 的正常抖动不会被放大成满行起伏。
const LAT_MIN_SPAN_MS = 2;
const LAT_MIN_SPAN_RATIO = 0.6;
function latRowRange(si) {
  return (_u, min, max) => {
    // 目标增减时 lat 已换成新数据、旧图要到 $nextTick 才重建，下标可能对不上，退回 uPlot 给的范围。
    const s = lat.series[si];
    let lo = s?.p1 != null ? Math.min(s.p1, s.tlo ?? s.p1) : min;
    let hi = s?.p99 != null ? Math.max(s.p99, s.thi ?? s.p99) : max;
    if (lo == null || hi == null) return [0, 10];
    const span = Math.max(LAT_MIN_SPAN_MS, (s?.med ?? hi) * LAT_MIN_SPAN_RATIO);
    // 跨度够大时也留一点上下边距，曲线不贴着绘图区边缘。
    const pad = hi - lo < span ? (span - (hi - lo)) / 2 : (hi - lo) * 0.08;
    lo -= pad;
    hi += pad;
    if (lo < 0) {
      hi -= lo;
      lo = 0;
    }
    return [lo, hi];
  };
}

// 行高只有一百像素左右，最多标三个刻度：从小到大试 1 / 2 / 2.5 / 5 × 10ⁿ 的步长，取第一个不超过三个刻度的。
const LAT_STEP_MANTS = [1, 2, 2.5, 5];
function latRowSplits(u) {
  const { min, max } = u.scales.y;
  if (!(max > min)) return [min];
  for (let p = 10 ** Math.floor(Math.log10((max - min) / 3)); ; p *= 10) {
    for (const m of LAT_STEP_MANTS) {
      const step = m * p;
      const first = Math.ceil(min / step) * step;
      if (first + 3 * step <= max) continue;
      const out = [];
      for (let v = first; v <= max; v += step) out.push(+v.toPrecision(6));
      return out;
    }
  }
}
const fmtMs = (v) => (v == null ? "" : v >= 1000 ? `${+(v / 1000).toFixed(1)} s` : `${+v.toPrecision(3)} ms`);

function clipToPlot(u) {
  const { ctx, bbox } = u;
  ctx.save();
  ctx.beginPath();
  ctx.rect(bbox.left, bbox.top, bbox.width, bbox.height);
  ctx.clip();
}

// 丢包画成底部的细竖条：宽度按一个点距，限制在几像素内并裁到绘图区，点少时也不会糊成一大块。
function drawLoss(si) {
  return (u) => {
    const s = lat.series[si];
    if (!s) return;
    const { ctx, bbox } = u;
    const dpr = devicePixelRatio;
    const step = u.valToPos(lat.from + lat.step, "x", true) - u.valToPos(lat.from, "x", true);
    const w = Math.min(Math.max(step * 0.8, 2 * dpr), 4 * dpr);
    clipToPlot(u);
    ctx.fillStyle = withAlpha(cssVar("temp"), 0.7);
    for (let i = 0; i < lat.t.length; i++) {
      if (!(s.lost[i] > 0)) continue;
      const x = u.valToPos(lat.t[i], "x", true);
      const h = (3 + (s.lost[i] / s.n[i]) * 9) * dpr;
      ctx.fillRect(x - w / 2, bbox.top + bbox.height - h, w, h);
    }
    ctx.restore();
  };
}

// 原始值的波动画成色带垫在趋势线下面（drawAxes 在画曲线之前触发）：每 LAT_BAND_PX 像素一桶，画该桶原始值的 P25–P75。
// 以前画的是原始淡线，上千个点挤在几百像素里连成一片锯齿；色带只表达"稳不稳"，尖峰交给 drawSpikes。
// 一桶不足 3 个点时分位数没有意义，色带在那里断开；不平滑（放大到点距够宽）时整条都不画。
const LAT_BAND_PX = 4;
function drawBand(si) {
  return (u) => {
    const s = lat.series[si];
    if (lat.trendHalf < 1 || !s) return;
    const { ctx, bbox } = u;
    // 点稀时（刚开始平滑，每像素零点几个点）固定 4 px 一桶会凑不够 3 个点，色带碎成一截一截；桶宽放大到平均每桶约 5 个点。
    const perPx = lat.t.length / (bbox.width / devicePixelRatio);
    const w = Math.max(LAT_BAND_PX, 5 / perPx) * devicePixelRatio;
    const segs = [];
    let seg = [];
    let col = null;
    let buf = [];
    const flush = () => {
      if (buf.length >= 3) {
        buf.sort((a, b) => a - b);
        seg.push([bbox.left + (col + 0.5) * w, u.valToPos(quantile(buf, 0.75), "y", true), u.valToPos(quantile(buf, 0.25), "y", true)]);
      } else if (seg.length) {
        segs.push(seg);
        seg = [];
      }
      buf = [];
    };
    for (let i = 0; i < lat.t.length; i++) {
      const v = s.p50[i];
      if (v == null) continue;
      const c = Math.floor((u.valToPos(lat.t[i], "x", true) - bbox.left) / w);
      if (c !== col) {
        if (col != null) flush();
        // 中间整桶没有数据（睡眠断档）：前一段到此为止。
        if (col != null && c > col + 1 && seg.length) {
          segs.push(seg);
          seg = [];
        }
        col = c;
      }
      buf.push(v);
    }
    flush();
    if (seg.length) segs.push(seg);
    clipToPlot(u);
    ctx.globalAlpha = 0.16;
    ctx.fillStyle = u.series[1].stroke(u, 1);
    for (const sg of segs) {
      if (sg.length < 2) continue;
      ctx.beginPath();
      sg.forEach(([x, top], k) => (k ? ctx.lineTo(x, top) : ctx.moveTo(x, top)));
      for (let k = sg.length - 1; k >= 0; k--) ctx.lineTo(sg[k][0], sg[k][2]);
      ctx.closePath();
      ctx.fill();
    }
    ctx.restore();
  };
}

// 平滑会削掉尖峰：高出趋势一定比例的原始点单独画成小圆点；超出量程的在顶边画一个三角，不为它把整行压扁。
// 不平滑时曲线就是原始值，量程也已包含全部点，不用另画。
const LAT_SPIKE_RATIO = 1.15;
const LAT_SPIKE_ABS_MS = 0.3;
function drawSpikes(si) {
  return (u) => {
    const s = lat.series[si];
    if (lat.trendHalf < 1 || !s) return;
    const { ctx, bbox } = u;
    const dpr = devicePixelRatio;
    const ymax = u.scales.y.max;
    const color = u.series[1].stroke(u, 1);
    const warn = cssVar("power");
    clipToPlot(u);
    for (let i = 0; i < lat.t.length; i++) {
      const v = s.p50[i];
      const t = s.trend[i];
      if (v == null || t == null || v <= t * LAT_SPIKE_RATIO + LAT_SPIKE_ABS_MS) continue;
      const x = u.valToPos(lat.t[i], "x", true);
      ctx.beginPath();
      if (v > ymax) {
        ctx.fillStyle = warn;
        ctx.moveTo(x - 3.5 * dpr, bbox.top + 6 * dpr);
        ctx.lineTo(x + 3.5 * dpr, bbox.top + 6 * dpr);
        ctx.lineTo(x, bbox.top);
        ctx.closePath();
      } else {
        ctx.fillStyle = color;
        ctx.arc(x, u.valToPos(v, "y", true), 1.8 * dpr, 0, Math.PI * 2);
      }
      ctx.fill();
    }
    ctx.restore();
  };
}

// 原始值超出量程时贴在绘图区上下边缘，和顶边的三角对上。
function rawPointY(u, v) {
  return Math.min(Math.max(u.valToPos(v, "y"), 0), u.over.clientHeight);
}

// uPlot 的光标圆点按 series 数据（平滑后的趋势）定位，行里显示的却是原始值；平滑时把圆点挪到原始值上，位置和数字才对得上。
// uPlot 1.6 没有自定义圆点位置的选项，它在触发 setCursor 之前已用 transform 定好位，这里直接覆盖。
function placeRawPoint(si) {
  return (u) => {
    const i = u.cursor.idx;
    const v = lat.series[si]?.p50[i];
    if (lat.trendHalf < 1 || i == null || v == null) return;
    const el = u.over.querySelector(".lat-pt");
    if (el) el.style.transform = `translate(${u.valToPos(lat.t[i], "x")}px,${rawPointY(u, v)}px)`;
  };
}

// 气泡跟着鼠标：内容由 Alpine 按 latHover 渲染，位置在这里直接改 DOM（mousemove 每帧都触发，不经过响应式）。
// 只在鼠标所在的那一行显示（latTipSi），放在光标右上方，靠右边时翻到左边，上方放不下时放到点的下方。
let latTipSi = -1;
function placeLatTip(si, ctx) {
  return (u) => {
    const tip = ctx.tip;
    const { idx, left } = u.cursor;
    if (!tip || si !== latTipSi || idx == null || left < 0) return;
    const s = lat.series[si];
    const v = s?.p50[idx] ?? s?.trend[idx];
    const b = ctx.box.getBoundingClientRect();
    const o = u.over.getBoundingClientRect();
    const py = v == null ? o.height / 2 : rawPointY(u, v);
    // 气泡刚出现时 Alpine 还没渲染出内容，量不到尺寸：宽度是 CSS 固定的 12rem，高度只用来判断上方放不放得下，
    // 向上放时用 translateY(-100%) 以底边对齐，不依赖量到的高度。
    const tw = tip.offsetWidth || 192;
    const th = tip.offsetHeight || 132;
    const ox = o.left - b.left;
    const oy = o.top - b.top;
    let x = ox + left + 14;
    if (x + tw > ox + o.width) x = ox + left - 14 - tw;
    const y = oy + py;
    tip.style.transform =
      y - 12 - th >= 0 ? `translate(${Math.round(x)}px,${Math.round(y - 12)}px) translateY(-100%)` : `translate(${Math.round(x)}px,${Math.round(y + 14)}px)`;
  };
}

// 没有探测的断档用虚线连起来，免得睡一晚曲线就碎成几截；虚线也表明这段没测，不冒充数据。
// 只连两侧都有延迟值的断档：一侧是全部超时（p50 为 null）时保持断开，"网络不通"是要看见的信号。
function drawGapBridges(si) {
  return (u) => {
    const s = lat.series[si];
    if (!lat.gaps.length || !s) return;
    const { ctx } = u;
    const dpr = devicePixelRatio;
    clipToPlot(u);
    ctx.lineWidth = 1.25 * dpr;
    ctx.setLineDash([3 * dpr, 4 * dpr]);
    ctx.globalAlpha = 0.6;
    ctx.strokeStyle = u.series[1].stroke(u, 1);
    ctx.beginPath();
    for (const g of lat.gaps) {
      const a = s.trend[g - 1];
      const b = s.trend[g + 1];
      if (a == null || b == null) continue;
      ctx.moveTo(u.valToPos(lat.t[g - 1], "x", true), u.valToPos(a, "y", true));
      ctx.lineTo(u.valToPos(lat.t[g + 1], "x", true), u.valToPos(b, "y", true));
    }
    ctx.stroke();
    ctx.restore();
  };
}

// 与 Tailwind 的 lg 断点一致：lg 起各行横排，图表上下对齐；以下每行是名称、图表、统计纵向堆叠。
const latRowsSideBySide = window.matchMedia("(min-width: 64rem)");

// 拖选时间段放大。没用 uPlot 自带的拖选：要在拖动时实时标出起止时间和时长，松手后还要把选区展开成整个绘图区做过渡。
// 选区画在外层容器上，lg 起纵向覆盖所有行：各行共用同一个时间窗口，在哪一行拖都一样。
// lg 以下行间夹着名称和统计，跨行会把它们盖住，只覆盖当前这张图。
// 只响应鼠标和触控笔：触屏上横向拖动会和页面滚动冲突，触屏用范围按钮即可。
function attachLatBrush(u, ctx) {
  const { box, sel, label } = ctx;
  const over = u.over;
  const [rangeEl, spanEl] = label.children;
  let x0 = null;
  let picked = null;
  const toX = (e) => Math.min(Math.max(e.clientX - over.getBoundingClientRect().left, 0), over.clientWidth);
  // 各行绘图区横向位置相同，纵向从第一行顶到最后一行底。
  const geom = () => {
    const b = box.getBoundingClientRect();
    const o = over.getBoundingClientRect();
    if (!latRowsSideBySide.matches) return { left: o.left - b.left, top: o.top - b.top, height: o.height };
    const overs = ctx.overs();
    const top = overs[0].getBoundingClientRect().top - b.top;
    return { left: o.left - b.left, top, height: overs[overs.length - 1].getBoundingClientRect().bottom - b.top - top };
  };
  const stop = () => {
    x0 = null;
    picked = null;
    latBrushing = false;
    label.hidden = true;
    window.removeEventListener("keydown", onKey);
  };
  const onKey = (e) => {
    if (e.key !== "Escape") return;
    sel.hidden = true;
    stop();
  };
  over.addEventListener("pointerdown", (e) => {
    if (e.button !== 0 || e.pointerType === "touch" || !lat.t.length) return;
    x0 = toX(e);
    over.setPointerCapture(e.pointerId);
    window.addEventListener("keydown", onKey);
  });
  over.addEventListener("pointermove", (e) => {
    if (x0 == null) return;
    const x1 = toX(e);
    // 几像素内的移动当作点击里的手抖，不弹选区。
    if (!picked && Math.abs(x1 - x0) < 4) return;
    if (!picked) {
      latBrushing = true;
      ctx.onStart();
    }
    const a = Math.min(x0, x1);
    const b = Math.max(x0, x1);
    picked = [u.posToVal(a, "x"), u.posToVal(b, "x")];
    const g = geom();
    sel.classList.remove("is-commit");
    sel.hidden = false;
    Object.assign(sel.style, { left: `${g.left + a}px`, top: `${g.top}px`, width: `${b - a}px`, height: `${g.height}px` });
    rangeEl.textContent = fmtTimeRange(picked[0], picked[1]);
    spanEl.textContent = fmtSpan(picked[1] - picked[0]);
    label.hidden = false;
    // 标签居中在选区上方，靠近两端时收进绘图区，不被卡片边缘裁掉。
    const lw = label.offsetWidth;
    const cx = g.left + (a + b) / 2 - lw / 2;
    label.style.left = `${Math.min(Math.max(cx, g.left), g.left + over.clientWidth - lw)}px`;
    label.style.top = `${g.top + 8}px`;
  });
  over.addEventListener("pointerup", () => {
    const p = picked;
    stop();
    if (!p) return;
    // 一次性的过渡（不是每帧数据驱动），动 left / width 的开销可以忽略。
    const g = geom();
    sel.classList.add("is-commit");
    Object.assign(sel.style, { left: `${g.left}px`, width: `${over.clientWidth}px` });
    setTimeout(() => {
      if (sel.classList.contains("is-commit")) sel.hidden = true;
    }, 450);
    ctx.onCommit(p[0], p[1]);
  });
  over.addEventListener("pointercancel", () => {
    sel.hidden = true;
    stop();
  });
  over.addEventListener("dblclick", () => ctx.onReset());
}

function destroyLatCharts() {
  for (const c of latCharts) {
    c.ro.disconnect();
    c.u.destroy();
  }
  latCharts.length = 0;
  // 被销毁的图收不到 pointerleave，这里补上。
  latTipSi = -1;
}

// 平滑窗口按像素定：宽度变化导致窗口变化时所有行一起重算。
function setLatChartsData(width) {
  latData(width);
  for (const c of latCharts) c.u.setData([lat.t, lat.series[c.si]?.trend ?? []]);
}

// 每个目标一张小图，x 轴范围相同、光标同步。x 轴刻度不画在图里，由页面在最后一行下方统一给出。
function buildLatCharts(els, ctx) {
  destroyLatCharts();
  if (!els.length || els.length !== lat.series.length) return;
  const muted = cssVar("muted");
  const font = "10px ui-sans-serif, -apple-system, sans-serif";
  const width = els[0].clientWidth || 300;
  latData(width);
  els.forEach((el, si) => {
    const color = cssVar(LAT_COLORS[si % LAT_COLORS.length]);
    const u = new uPlot(
      {
        width: el.clientWidth || 300,
        height: el.clientHeight || 96,
        padding: LAT_PAD,
        legend: { show: false },
        // 只留竖线：多行时每行一条横线只会添乱，读数看左右两侧的数字。
        cursor: { sync: { key: "lat" }, y: false, drag: { x: false, y: false }, points: { size: 6 } },
        scales: {
          x: { time: true, range: () => [lat.from, lat.to] },
          y: { range: latRowRange(si) },
        },
        axes: [
          { show: false },
          {
            stroke: muted,
            font,
            size: LAT_Y_AXIS_W,
            gap: 6,
            grid: { stroke: cssVar("line"), width: 1 },
            ticks: { show: false },
            splits: latRowSplits,
            values: (_, vals) => vals.map(fmtMs),
          },
        ],
        series: [
          {},
          {
            stroke: color,
            width: 1.75,
            // 不写死 show：数据稀疏时 uPlot 自动画点，刚开始积累的几个点不会只剩几段看不清的短线。
            points: { size: 5, width: 1.5 },
            // 给光标圆点一个可查找的 class，供 placeRawPoint 定位。
            class: "lat-pt",
          },
        ],
        hooks: {
          drawAxes: [drawBand(si)],
          draw: [drawGapBridges(si), drawLoss(si), drawSpikes(si)],
          setCursor: [placeRawPoint(si), (u) => ctx.onHover(u), placeLatTip(si, ctx)],
        },
      },
      [lat.t, lat.series[si].trend],
      el,
    );
    u.over.addEventListener("pointerenter", () => {
      latTipSi = si;
      ctx.onTipRow(si);
    });
    u.over.addEventListener("pointerleave", () => {
      if (latTipSi !== si) return;
      latTipSi = -1;
      ctx.onTipRow(-1);
    });
    let pending = 0;
    const ro = new ResizeObserver(() => {
      cancelAnimationFrame(pending);
      pending = requestAnimationFrame(() => {
        if (el.clientWidth <= 0 || el.clientHeight <= 0) return;
        u.setSize({ width: el.clientWidth, height: el.clientHeight });
        if (si !== 0) return;
        ctx.onWidth(el.clientWidth);
        if (trendHalf(el.clientWidth) !== lat.trendHalf) setLatChartsData(el.clientWidth);
      });
    });
    ro.observe(el);
    attachLatBrush(u, ctx);
    latCharts.push({ u, ro, si });
  });
}

const UNSET = Symbol("unset");

document.addEventListener("alpine:init", () => {
  // x-num.<fmt>="expr"：数字变化时缓动过渡，而不是直接跳变。
  Alpine.directive("num", (el, { modifiers, expression }, { evaluateLater, effect, cleanup }) => {
    const get = evaluateLater(expression);
    const fmt = FMT[modifiers[0]] ?? FMT.int;
    let cur = null;
    // 不能用 null 作初值：表达式首次求值常常就是 null（数据未到），会被当成"没变"而跳过，占位符"—"出不来。
    let target = UNSET;
    let shown = null;
    let raf = 0;
    // 每帧都会触发重排重绘，高刷屏上开销按帧率放大：显示的字符串没变就不碰 DOM。
    const show = (s) => {
      if (s !== shown) el.textContent = shown = s;
    };
    effect(() =>
      get((v) => {
        // 每帧数据都会重新求值所有表达式；目标值没变就别重启缓动。
        if (v === target) return;
        target = v;
        cancelAnimationFrame(raf);
        if (v == null || Number.isNaN(v)) {
          cur = null;
          show("—");
          return;
        }
        if (cur == null || reducedMotion.matches || document.hidden) {
          cur = v;
          show(fmt(v));
          return;
        }
        const from = cur;
        const t0 = performance.now();
        let drawn = t0;
        const step = (now) => {
          const k = Math.min(1, (now - t0) / NUM_EASE_MS);
          cur = from + (v - from) * (1 - (1 - k) ** 3);
          if (k === 1 || now - drawn >= NUM_FRAME_MS) {
            drawn = now;
            show(fmt(cur));
          }
          if (k < 1) raf = requestAnimationFrame(step);
        };
        raf = requestAnimationFrame(step);
      }),
    );
    cleanup(() => cancelAnimationFrame(raf));
  });

  // x-spin="0..1"：按转速比例持续旋转。用累积角度而不是 CSS 动画，改变速度时不会跳帧。
  Alpine.directive("spin", (el, { expression }, { evaluateLater, effect, cleanup }) => {
    const get = evaluateLater(expression);
    let speed = 0;
    let angle = 0;
    let last = 0;
    let raf = 0;
    // 提升为独立合成层：每帧只改 transform 时由合成器旋转，不重绘所在卡片。
    el.style.willChange = "transform";
    const tick = (now) => {
      angle = (angle + (speed * (now - last)) / 1000) % 360;
      last = now;
      el.style.transform = `rotate(${angle}deg)`;
      raf = speed > 0 && !reducedMotion.matches ? requestAnimationFrame(tick) : 0;
    };
    effect(() =>
      get((v) => {
        speed = v > 0 ? 90 + v * 900 : 0;
        // 停转时不留空转的 rAF 循环；重新转起来时从当前时刻计时，避免角度跳变。
        if (!raf && speed > 0 && !reducedMotion.matches) {
          last = performance.now();
          raf = requestAnimationFrame(tick);
        }
      }),
    );
    cleanup(() => cancelAnimationFrame(raf));
  });

  Alpine.data("dash", () => {
    let es = null;
    let latTimer = 0;
    // 切换范围、回到前台和定时刷新可能并发请求：只认最新一次，旧响应既不覆盖数据也不再排定时器，免得轮询链越叠越多。
    let latSeq = 0;

    return {
      m: null,
      soc: null,
      host: "",
      corePaths: {},
      ioStats: {},
      kpiStats: {},
      // 实时迷你图的悬停位置：{ key, idx }，鼠标离开时为 null。
      sparkHover: null,
      coreGridW: 0,
      multiDie: false,
      status: "connecting",
      error: "",
      lang: initialLang(),
      theme: THEMES.includes(loadPref("theme")) ? loadPref("theme") : "system",
      latEnabled: false,
      latRange: Object.hasOwn(LAT_RANGES, loadPref("lat-range") ?? "") ? loadPref("lat-range") : "24h",
      latHover: null,
      // 鼠标所在的行：气泡只在这一行弹出，其他行只有竖线和圆点。
      latTipRow: -1,
      latVer: 0,
      latError: "",
      // 状态条的颜色和提示文案只随数据和语言变化，单独存放：放进 latRows 会在每次 mousemove 时重建上百个 Date 和字符串。
      latBucketRows: [],
      // 延迟图绘图区宽度，用来决定最后一行下方标几个时间刻度。
      latPlotW: 0,
      latAxisW: LAT_Y_AXIS_W,
      // 拖选放大后的绝对时间段 {from, to}（unix 秒）；null 表示跟随范围按钮看到现在。不存偏好：放大是临时查看。
      latZoom: null,
      // 用户主动切换窗口时图表先变淡，新数据到了再恢复，定时刷新不触发。
      latLoading: false,

      t(key, ...args) {
        const v = I18N[this.lang][key] ?? I18N.zh[key];
        return typeof v === "function" ? v(...args) : v;
      },

      applyLang() {
        document.documentElement.lang = this.lang === "zh" ? "zh-CN" : "en";
        document.title = this.host ? `${this.host} · ${this.t("title")}` : this.t("title");
      },

      toggleLang() {
        this.lang = this.lang === "zh" ? "en" : "zh";
        savePref("lang", this.lang);
        this.applyLang();
        this.buildLatBuckets();
      },

      onSparkHover(key, idx) {
        if (idx == null) {
          if (this.sparkHover?.key === key) this.sparkHover = null;
          return;
        }
        if (this.sparkHover?.key === key && this.sparkHover.idx === idx) return;
        this.sparkHover = { key, idx };
      },

      applyTheme() {
        const resolved = resolveTheme(this.theme);
        if (document.documentElement.dataset.theme === resolved) return;
        setTheme(resolved);
        // 图表颜色在创建时从 CSS 变量取值，主题变了只能重建。
        this.sparkHover = null;
        buildCharts(this.$root, (k, i) => this.onSparkHover(k, i));
        this.rebuildLatChart();
      },

      cycleTheme() {
        this.theme = THEMES[(THEMES.indexOf(this.theme) + 1) % THEMES.length];
        savePref("theme", this.theme);
        this.applyTheme();
      },

      init() {
        this.applyLang();
        setTheme(resolveTheme(this.theme));
        this.$nextTick(() => buildCharts(this.$root, (k, i) => this.onSparkHover(k, i)));
        new ResizeObserver(([entry]) => {
          this.coreGridW = entry.contentRect.width;
        }).observe(this.$refs.coreCard);
        // 在后台标签页打开（或恢复会话）时不会触发 visibilitychange，需要在这里就判断。
        if (document.hidden) this.status = "paused";
        else this.connect();
        document.addEventListener(
          "pointerdown",
          (e) => {
            if (e.pointerType !== "mouse") clearSparkCursors(e.target);
          },
          { passive: true },
        );
        document.addEventListener("visibilitychange", () => {
          if (document.hidden) {
            this.disconnect();
            // 已排好的刷新不能在后台照常触发。
            clearTimeout(latTimer);
            return;
          }
          this.connect();
          // 探测在服务端后台持续进行，页面只是不在隐藏时拉取；回到前台立刻补一次。没开启探测就不用问了。
          if (this.latEnabled || this.latError) this.fetchLatency();
        });
        this.fetchLatency();
        darkScheme.addEventListener("change", () => {
          if (this.theme === "system") this.applyTheme();
        });
      },

      connect() {
        if (es) return;
        this.status = "connecting";
        // 带上已有的最后时间戳，服务端只回放之后的帧：切回标签页时不必重新下载整段 5 分钟历史。
        const last = hist.t[hist.t.length - 1];
        es = new EventSource(last != null ? `api/stream?since=${last}` : "api/stream");
        es.addEventListener("meta", (e) => {
          try {
            const meta = JSON.parse(e.data);
            if (meta?.host) {
              this.host = meta.host;
              this.applyLang();
            }
          } catch {
            // 忽略格式异常的元信息，不影响主数据流。
          }
        });
        es.addEventListener("history", (e) => {
          let frames;
          try {
            frames = JSON.parse(e.data);
          } catch {
            return;
          }
          if (Array.isArray(frames) && frames.length) this.onHistory(frames);
        });
        es.addEventListener("metrics", (e) => {
          let data;
          try {
            data = JSON.parse(e.data);
          } catch (err) {
            this.status = "error";
            this.error = this.t("parseErr", err.message);
            return;
          }
          this.onMetrics(data);
        });
        es.addEventListener("status", (e) => {
          this.status = "error";
          try {
            this.error = JSON.parse(e.data).message;
          } catch {
            this.error = e.data;
          }
        });
        es.onerror = () => {
          // EventSource 会自动重连；只在没有更具体错误时显示"重连中"。
          if (this.status !== "error") this.status = "reconnecting";
          // 服务返回非 200 或错误的 Content-Type 时浏览器会永久放弃，只能自己重建连接。
          if (es?.readyState === EventSource.CLOSED) {
            es = null;
            setTimeout(() => {
              if (!document.hidden) this.connect();
            }, RECONNECT_MS);
          }
        };
      },

      disconnect() {
        if (!es) return;
        es.close();
        es = null;
        this.status = "paused";
      },

      async fetchLatency() {
        clearTimeout(latTimer);
        const seq = ++latSeq;
        try {
          const z = this.latZoom;
          const res = await fetch(z ? `api/latency?from=${z.from}&to=${z.to}` : `api/latency?range=${LAT_RANGES[this.latRange].q}`);
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const resp = await res.json();
          if (seq !== latSeq) return;
          this.latEnabled = resp.enabled;
          this.latError = "";
          if (!resp.enabled) return;
          const changed = setLatency(resp);
          // 偏好里存的范围超过了 -probe-keep 时按钮已被隐藏，高亮改到最长的那个（服务端本来就按保留期裁过窗口）。
          if (!this.latRanges.includes(this.latRange)) this.latRange = this.latRanges.at(-1);
          this.buildLatBuckets();
          this.latVer++;
          // 目标增减时行数变了，要等 Alpine 渲染出新的图表容器再重建。
          if (changed || !latCharts.length) this.$nextTick(() => this.rebuildLatChart());
          else {
            setLatChartsData(latCharts[0].u.width);
            // 窗口跟着时间右移，旧下标对应的已是另一个时刻：按光标当前位置重新取点（同步给各行，并经 setCursor 钩子更新 latHover）。
            const u = latCharts[0].u;
            if (this.latHover != null && u.cursor.left >= 0) u.setCursor({ left: u.cursor.left, top: u.cursor.top });
          }
        } catch (err) {
          if (seq !== latSeq) return;
          this.latError = this.t("latErr", err.message);
        }
        this.latLoading = false;
        // 没开启探测就不再轮询；开启后按探测间隔刷新，页面隐藏时停下。放大看的是过去固定的一段，不用刷新。
        if ((this.latEnabled || this.latError) && !document.hidden && !this.latZoom) {
          latTimer = setTimeout(() => this.fetchLatency(), (lat.interval || 60) * 1000);
        }
      },

      // 放大状态下点当前高亮的按钮也要生效：作用是退出放大回到实时。
      setLatRange(r) {
        if (r === this.latRange && !this.latZoom) return;
        this.latRange = r;
        savePref("lat-range", r);
        this.latZoom = null;
        this.reloadLatency();
      },

      reloadLatency() {
        this.latHover = null;
        this.latLoading = true;
        this.fetchLatency();
      },

      // 选得太窄时以中心扩到最小跨度：每个状态条分段至少要有一个点，否则状态条一半是"无数据"。
      zoomLat(from, to) {
        const now = Date.now() / 1000;
        const minSpan = LAT_BUCKETS * lat.interval;
        if (to - from < minSpan) {
          const c = (from + to) / 2;
          from = c - minSpan / 2;
          to = c + minSpan / 2;
        }
        if (to > now) {
          from -= to - now;
          to = now;
        }
        from = Math.max(from, now - lat.keep);
        this.latZoom = { from: Math.floor(from), to: Math.ceil(to) };
        this.reloadLatency();
      },

      // 每次平移半个窗口，前后两屏有一半重叠，不会看漏跨在边界上的波动。
      panLat(dir) {
        const z = this.latZoom;
        if (!z) return;
        const span = z.to - z.from;
        const now = Date.now() / 1000;
        const from = Math.min(Math.max(z.from + (dir * span) / 2, now - lat.keep), now - span);
        this.latZoom = { from: Math.floor(from), to: Math.floor(from) + span };
        this.reloadLatency();
      },

      resetLatZoom() {
        if (!this.latZoom) return;
        this.latZoom = null;
        this.reloadLatency();
      },

      get latPan() {
        void this.latVer;
        const z = this.latZoom;
        if (!z) return { prev: false, next: false };
        const now = Date.now() / 1000;
        return { prev: z.from > now - lat.keep + lat.interval, next: z.to < now - lat.interval };
      },

      get latZoomText() {
        const z = this.latZoom;
        return z ? fmtTimeRange(z.from, z.to) : "";
      },

      get latZoomSpan() {
        const z = this.latZoom;
        return z ? fmtSpan(z.to - z.from) : "";
      },

      rebuildLatChart() {
        // 旧图的下标对新数据没有意义，等鼠标再动时重新取。
        this.latHover = null;
        const box = this.$refs.latBox;
        this.latTipRow = -1;
        buildLatCharts([...box.querySelectorAll("[data-lat-chart]")], {
          box,
          sel: this.$refs.latSel,
          label: this.$refs.latSelLabel,
          tip: this.$refs.latTip,
          overs: () => latCharts.map((c) => c.u.over),
          onHover: (u) => this.onLatCursor(u),
          onTipRow: (si) => {
            this.latTipRow = si;
          },
          onWidth: (w) => {
            this.latPlotW = w - LAT_Y_AXIS_W - LAT_PAD[1] - LAT_PAD[3];
          },
          onStart: () => {
            this.latHover = null;
          },
          onCommit: (from, to) => this.zoomLat(from, to),
          onReset: () => this.resetLatZoom(),
        });
      },

      // 各行光标同步，每行都会触发；位置相同，结果一样。
      onLatCursor(u) {
        const { idx, left } = u.cursor;
        // 光标落在没有数据的区域（窗口左侧还没积累、睡眠断档）时 uPlot 仍会吸附到最近的点，
        // 离得太远就不显示，免得把几小时前的值当成光标处的值。
        const near = !latBrushing && idx != null && left >= 0 && lat.t[idx] != null && Math.abs(lat.t[idx] - u.posToVal(left, "x")) <= lat.step * 2.5;
        this.latHover = near ? idx : null;
      },

      // 时间刻度画在最后一行下方而不是每张图里：各行共用时间轴，重复画只会挤占高度。
      // 按宽度能放下的个数挑步长并对齐到整点；小时及以上的步长按本地时间对齐，天的刻度落在午夜。
      get latAxisTicks() {
        void this.latVer;
        const { from, to } = lat;
        const span = to - from;
        if (span <= 0 || this.latPlotW <= 0) return [];
        const long = span > 36 * 3600;
        // 带日期的标签更宽，间距要放大。
        const max = Math.max(2, Math.floor(this.latPlotW / (long ? 120 : 80)));
        const step = LAT_X_INCRS.find((v) => span / v <= max) ?? LAT_X_INCRS.at(-1);
        const off = -new Date(from * 1000).getTimezoneOffset() * 60;
        const out = [];
        for (let ts = Math.ceil((from + off) / step) * step - off; ts <= to; ts += step) {
          const f = (ts - from) / span;
          // 贴近两端的刻度收进绘图区，不被卡片边缘裁掉。
          const shift = f < 0.05 ? "0" : f > 0.95 ? "-100%" : "-50%";
          out.push({ key: ts, label: latTickLabel(ts, long), style: `left: ${f * 100}%; transform: translateX(${shift})` });
        }
        return out;
      },

      // 聚合的点显示它覆盖的整段时间：只写一个时刻会让人以为那是某一轮的值。
      get latTipTime() {
        const ts = this.latHover == null ? null : lat.t[this.latHover];
        if (ts == null) return "";
        if (lat.step <= lat.interval) return fmtMdHm(ts);
        const start = ts - (ts % lat.step);
        return fmtTimeRange(start, start + lat.step);
      },

      buildLatBuckets() {
        this.latBucketRows = lat.summary.map((sum) =>
          sum.buckets.map((b) => ({
            state: b.state,
            color: b.state ? LAT_STATE_COLOR[b.state] : null,
            title: b.state ? this.t("lat.bucketLoss", fmtMdHm(b.t), fmtPct(b.loss)) : this.t("lat.bucketNone", fmtMdHm(b.t)),
          })),
        );
      },

      get latHoverBucket() {
        const h = this.latHover;
        return h != null && lat.t[h] != null ? Math.floor(((lat.t[h] - lat.from) / (lat.to - lat.from)) * LAT_BUCKETS) : -1;
      },

      // 悬停图表时大数字和状态换成该时刻的值；统计始终是整个时间范围的汇总，这一刻的峰值和丢包在气泡里。
      get latRows() {
        void this.latVer;
        const h = this.latHover;
        const ms = (v, d = 1) => (v != null ? `${v.toFixed(d)}` : "—");
        return lat.series.map((s, i) => {
          const sum = lat.summary[i];
          const lost = h != null ? s.lost[h] : null;
          const state = h != null ? (lost == null ? null : lossState(lost, s.n[h])) : sum.lastState;
          const modeLabel = s.mode === "direct" && lat.physIface ? `${this.t("lat.direct")} (${lat.physIface})` : this.t(`lat.${s.mode}`);
          const modeTip = s.mode === "direct" && lat.physErr ? this.t("lat.directErrTip", lat.physErr) : this.t(`lat.${s.mode}Tip`);
          const addr = s.id.replace(/^tls:/, "");
          const addrTip = s.ip ? `${addr} · ${this.t("lat.resolvedIP", s.ip)}` : null;
          const stateTip = s.lastErr ? this.t("lat.lastErr", s.lastErrAt ? fmtMdHm(s.lastErrAt) : "—", s.lastErr) : null;
          return {
            id: s.id,
            name: s.name,
            mode: s.mode,
            modeLabel,
            modeTip,
            addr,
            addrTip,
            color: LAT_COLORS[i % LAT_COLORS.length],
            value: h != null ? s.p50[h] : sum.last,
            state,
            stateColor: state && LAT_STATE_COLOR[state],
            stateTip,
            stats: [
              [this.t("lat.avg"), ms(sum.avg), "ms"],
              [this.t("lat.p95"), ms(sum.p95), "ms"],
              [this.t("lat.jitter"), ms(sum.jitter), "ms"],
              [this.t("lat.loss"), fmtPct(sum.loss), ""],
            ],
          };
        });
      },

      // 气泡内容：原始中位数是主数字（和光标圆点对齐），趋势是图上那条线的值。
      get latTip() {
        void this.latVer;
        const h = this.latHover;
        const si = this.latTipRow;
        const s = lat.series[si];
        if (h == null || !s) return null;
        const lost = s.lost[h];
        const lo = s.min[h];
        const hi = s.max[h];
        const loS = fmtMs(lo);
        const hiS = fmtMs(hi);
        const range = lo != null && hi != null ? `${lo < 1000 && hi < 1000 ? loS.replace(/ ms$/, "") : loS} – ${hiS}` : hiS || "—";
        return {
          name: s.name,
          color: LAT_COLORS[si % LAT_COLORS.length],
          time: this.latTipTime,
          value: s.p50[h] != null ? fmtMs(s.p50[h]) : lost != null ? this.t("lat.timeout") : "—",
          down: s.p50[h] == null && lost != null,
          trend: fmtMs(s.trend[h]) || "—",
          range,
          loss: lost != null ? fmtLoss(lost, s.n[h]) : "—",
          lossBad: lost > 0,
        };
      },

      // 只列保留期内看得全的范围，再加一个刚好覆盖保留期的：保留 7 天时 30d 和 7d 看到的一样，留着只会让人困惑。
      get latRanges() {
        void this.latVer;
        const keys = Object.keys(LAT_RANGES);
        const i = lat.keep ? keys.findIndex((k) => LAT_RANGES[k].sec >= lat.keep * 0.99) : -1;
        return i < 0 ? keys : keys.slice(0, i + 1);
      },

      get latHintText() {
        void this.latVer;
        const base = this.t("latHint", lat.interval, lat.count);
        return lat.step > lat.interval ? `${base} · ${this.t("lat.stepHint", lat.step)}` : base;
      },

      get latEmpty() {
        void this.latVer;
        return lat.t.length === 0;
      },

      onHistory(frames) {
        let paths = null;
        let changed = false;
        // 服务端回放时去掉了每帧的 soc，芯片信息从紧随其后的实时帧取。
        for (const frame of frames) {
          if (pushHistory(frame, true)) changed = true;
          const p = updateCorePaths(frame, true);
          if (p) paths = p;
        }
        if (paths) this.corePaths = paths;
        if (changed) {
          this.ioStats = ioWindowStats();
          this.kpiStats = kpiWindowStats();
          refreshCharts();
        }
      },

      onMetrics(data) {
        const { soc, ...rest } = data;
        if (soc && !this.soc) this.soc = soc;
        this.multiDie = rest.cpu_tiers?.some((t) => t.cores.some((c) => c.die_id > 0)) ?? false;
        this.m = rest;
        const paths = updateCorePaths(rest);
        if (paths) this.corePaths = paths;
        this.status = "live";
        this.error = "";
        if (pushHistory(rest)) {
          this.ioStats = ioWindowStats();
          this.kpiStats = kpiWindowStats();
          refreshCharts();
        }
      },

      clamp01: (v) => Math.min(1, Math.max(0, v || 0)),
      ratio: (a, b) => (a != null && b > 0 ? Math.min(1, a / b) : 0),

      tierName(label) {
        return ["E", "P", "S", "_"].includes(label) ? this.t(`tier.${label}`) : this.t("tierOther", label);
      },

      // 簇从低到高排列：最低是能效核（E），最高是 cpu 主色，三簇芯片（如 M6）的中间簇用单独的颜色。
      tierColor(ti, n) {
        if (n <= 1) return "cpu";
        if (ti === 0) return "ecpu";
        return ti === n - 1 ? "cpu" : "mcpu";
      },

      coreKey,
      tierKey,

      get coreCount() {
        return (this.m?.cpu_tiers ?? []).reduce((n, t) => n + t.cores.length, 0);
      },

      // 多 die（Ultra）或核心很多时 CPU 卡片切紧凑并独占一行，功耗卡片也随之占满下一行。
      // M1 Ultra 只有 20 核，但同样是两个 die 拼成，按 Ultra 处理。
      get manyCores() {
        return this.multiDie || this.coreCount > CORE_MANY;
      },

      get coreCompact() {
        return this.manyCores || (this.coreGridW > 0 && this.coreGridW < CORE_COMPACT_BELOW_PX);
      },

      // 多 die 时格子里只写簇内编号，die 由行首的 D0 / D1 标出；悬停提示里仍带完整名字。
      coreName(tier, core) {
        const label = tier.label === "_" ? "C" : tier.label;
        return `${label}${core.core_id}`;
      },

      coreTitle(tier, core) {
        const name = this.multiDie ? `D${core.die_id}·${this.coreName(tier, core)}` : this.coreName(tier, core);
        const eff = core.scaled_ratio != null ? ` · ${this.t("scaledPct", Math.round(core.scaled_ratio * 100))}` : "";
        return `${name} · ${core.freq_mhz} MHz · ${Math.round(core.active_ratio * 100)}%${eff}`;
      },

      // 底色深浅连续表示占用，只改 background-color，不再用阈值 + 光晕：
      // 30% 和 59% 以前看起来一样，跨过 60% 时整格突然亮起；box-shadow 光晕每次变化都要重绘一圈模糊。
      coreHeat(r) {
        return `color-mix(in oklab, var(--c) ${(3 + this.clamp01(r) * 35).toFixed(1)}%, transparent)`;
      },

      // CPU 卡按实际的簇数、核数、die 和卡片宽度排版，不看芯片型号：
      // 1. 每簇按 die 分行，一个 die 一行放不下时在 die 内均分成几行（12 核放不下时排 6+6，不排 8+4），多 die 时行首标 D0 / D1；
      // 2. 按最小格宽把各簇像文字一样排成若干行，再把统一格宽放大到让最满的那一行刚好铺满：
      //    全部放得下一行时就是并排均分（M4 的 6E + 4P），放不下时各行格宽仍一致、列对齐，宽屏上的 Ultra 也不会右边空一大片；
      // 3. 多 die 或核心很多时切紧凑（见 coreCompact / manyCores）。
      get coreLayout() {
        const tiers = this.m?.cpu_tiers ?? [];
        const W = this.coreGridW;
        const labelW = this.multiDie ? CORE_DIE_LABEL_PX : 0;
        const cap = Math.max(1, Math.floor((W - labelW + CORE_GAP_PX) / (CORE_CELL_MIN_PX + CORE_GAP_PX)));
        const groups = tiers.map((tier, ti) => {
          const dies = new Map();
          for (const c of tier.cores) {
            const d = c.die_id ?? 0;
            if (!dies.has(d)) dies.set(d, []);
            dies.get(d).push(c);
          }
          const rows = [];
          for (const [die, cores] of [...dies].sort((a, b) => a[0] - b[0])) {
            const per = Math.ceil(cores.length / Math.ceil(cores.length / cap));
            for (let i = 0; i < cores.length; i += per) {
              rows.push({ key: `${die}-${i}`, label: i === 0 ? `D${die}` : "", cores: cores.slice(i, i + per) });
            }
          }
          // 颜色在这里算好：模板里写 coreLayout.length 会让这个 getter 每帧多跑一遍。
          return { tier, ti, rows, cols: Math.max(1, ...rows.map((r) => r.cores.length)), color: this.tierColor(ti, tiers.length) };
        });
        const lines = [];
        let used = 0;
        for (const g of groups) {
          const w = labelW + g.cols * CORE_CELL_MIN_PX + (g.cols - 1) * CORE_GAP_PX;
          if (lines.length && used + CORE_TIER_GAP_PX + w <= W) {
            lines.at(-1).push(g);
            used += CORE_TIER_GAP_PX + w;
          } else {
            lines.push([g]);
            used = w;
          }
        }
        let cellW = Infinity;
        for (const line of lines) {
          const fixed = line.reduce((s, g) => s + labelW + (g.cols - 1) * CORE_GAP_PX, 0) + (line.length - 1) * CORE_TIER_GAP_PX;
          cellW = Math.min(cellW, (W - fixed) / line.reduce((s, g) => s + g.cols, 0));
        }
        // 舍掉小数尾巴：各格宽度加起来不能因为舍入多出零点几像素，把最后一簇挤到下一行。
        cellW = Math.floor(cellW * 100) / 100;
        // 窄卡片（手机）上每簇各占一行，统一格宽会让核少的簇右边空一截；紧凑格子没有曲线，拉宽不会变形，这时让每簇铺满整行。
        // 宽度还没量到（W 为 0）时也先铺满，量到后再按格宽排。
        const sized = W > 0 && !(this.coreCompact && !this.manyCores && lines.length > 1);
        const headMin = CORE_TIER_HEAD_PX[this.lang] ?? CORE_TIER_HEAD_PX.en;
        return groups.map((g) => {
          const width = sized ? labelW + g.cols * cellW + (g.cols - 1) * CORE_GAP_PX : W;
          return {
            ...g,
            showMax: W <= 0 || width >= headMin,
            box: sized ? `flex: none; width: ${width}px` : "flex: 1 1 100%",
            grid: `grid-template-columns: repeat(${g.cols}, ${sized ? `${cellW}px` : "minmax(0, 1fr)"})`,
          };
        });
      },

      maxFreq(label) {
        const freqs = this.soc?.cpu_tiers?.find((t) => t.label === label)?.freqs;
        return freqs?.length ? Math.max(...freqs) : 0;
      },

      get gpuMaxFreq() {
        const freqs = this.soc?.gpu_freqs;
        return freqs?.length ? Math.max(...freqs) : 0;
      },

      get hasBattery() {
        const m = this.m;
        // 不看 battery_plugged：台式机若也报「已插电」，会被当成有电池并显示「电池 0%」。
        return m?.battery_percent != null && (m.battery_percent > 0 || m.battery_charging);
      },

      // 仅对笔记本（有电池）显示净充电功率：台式机的适配器与整机差值是电源损耗，不是电池充电。
      get chargePowerText() {
        const m = this.m;
        if (!this.hasBattery || !m?.battery_charging || m.dc_in_power == null || m.sys_power == null) return "";
        const net = m.dc_in_power - m.sys_power;
        return net >= 0.5 ? this.t("chargingPower", FMT.w(net)) : "";
      },

      freqRatio(label, mhz) {
        const max = this.maxFreq(label);
        return max > 0 ? Math.min(1, mhz / max) : 1;
      },

      // 40°C 以下算冷，90°C 以上算热，中间线性过渡，用于图标变色。
      heat: (t) => Math.min(1, Math.max(0, ((t ?? 0) - 40) / 50)),

      get statusMeta() {
        const color = { live: "mem", connecting: "muted", reconnecting: "power", paused: "muted", error: "temp" }[this.status];
        return color ? { text: this.t(`status.${this.status}`), color } : { text: this.status, color: "muted" };
      },

      get metaItems() {
        const s = this.soc;
        const m = this.m;
        const items = [];
        if (s) {
          items.push(s.mac_model);
          const cores = (s.cpu_tiers ?? []).map((t) => `${t.cores}${t.label}`).join(" + ");
          if (cores) items.push(`${cores} CPU`);
          if (s.gpu_cores) items.push(this.t("gpuCores", s.gpu_cores));
          if (s.memory_gb) items.push(`${s.memory_gb} GB`);
        }
        if (m?.uptime != null) {
          const u = m.uptime;
          items.push(this.t("uptime", Math.floor(u / 86400), Math.floor((u % 86400) / 3600), Math.floor((u % 3600) / 60)));
        }
        // 台式机（如 Mac mini）也会上报 0% 且未充电的电池字段，这种情况视为没有电池。
        if (this.hasBattery) {
          items.push(this.t("battery", m.battery_percent, m.battery_charging, m.battery_plugged));
        }
        return items;
      },

      get gauges() {
        const m = this.m;
        const mem = m?.memory;
        const tiers = m?.cpu_tiers ?? [];
        const memRatio = mem ? this.ratio(mem.ram_usage, mem.ram_total) : null;
        const watts = (v) => (v == null ? "— W" : `${FMT.w(v)} W`);
        const st = this.kpiStats;
        const peak = (s, fmt, unit) => `${this.t("peak")} ${s ? fmt(s.peak) : "—"}${unit}`;
        const pctPeak = (s) => peak(s, FMT.int, "%");
        const temp = st.temp;
        // 各传感器温度和风扇在散热卡里，这里只给历史视角：均值和窗口内的升降。窗口不足半分钟时变化量没有意义。
        const tempLines = temp
          ? [
              this.t("tempAvg", FMT.temp(temp.avg)),
              temp.span >= 30 ? this.t("tempDelta", Math.max(1, Math.round(temp.span / 60)), `${temp.delta >= 0 ? "+" : "−"}${FMT.temp(Math.abs(temp.delta))}`) : "",
            ]
          : ["—"];
        const gpuMax = this.gpuMaxFreq;
        const eff = (r) => (r != null ? ` · ${this.t("scaledPct", Math.round(r * 100))}` : "");
        const cpuLines = (freqs, pow, r) => [freqs?.length ? `${freqs.map(([l, f]) => `${l} ${f}`).join(" · ")} MHz` : "— MHz", `${watts(pow)}${eff(r)}`];
        const gpuLines = (freq, pow, r) => [freq != null ? `${freq}${gpuMax ? ` / ${gpuMax}` : ""} MHz` : "— MHz", `${watts(pow)}${eff(r)}`];
        const memLines = (used, total, press) =>
          used != null && total != null ? [`${FMT.gb(used)} / ${FMT.gb(total)} GB`, press != null ? this.t("pressure", press) : ""] : ["—"];
        const sh = this.sparkHover;
        const hoverOf = (key) => (sh?.key === key && hist.t[sh.idx] != null ? sh.idx : null);
        const hCpu = hoverOf("cpu");
        const hGpu = hoverOf("gpu");
        const hMem = hoverOf("mem");
        const hTemp = hoverOf("temp");
        const cpuDisp = hCpu != null ? hist.cpu[hCpu] : m ? m.cpu_active_ratio * 100 : null;
        const gpuDisp = hGpu != null ? hist.gpu[hGpu] : m ? m.gpu_active_ratio * 100 : null;
        const memDisp = hMem != null ? hist.mem[hMem] : memRatio == null ? null : memRatio * 100;
        const tempDisp = hTemp != null ? hist.temp[hTemp] : m?.temp?.cpu_temp_avg;
        return [
          {
            key: "cpu",
            label: "CPU",
            color: "cpu",
            value: cpuDisp == null ? null : cpuDisp / 100,
            display: cpuDisp,
            unit: "%",
            hovered: hCpu != null,
            peak: hCpu != null ? fmtHms(hist.t[hCpu]) : pctPeak(st.cpu),
            lines:
              hCpu != null
                ? cpuLines(hist.tierFreq[hCpu], hist.cpuPow[hCpu], hist.cpuEff[hCpu])
                : cpuLines(tiers.map((t) => [t.label, t.freq_mhz]), m?.cpu_power, m?.cpu_scaled_ratio),
          },
          {
            key: "gpu",
            label: "GPU",
            color: "gpu",
            value: gpuDisp == null ? null : gpuDisp / 100,
            display: gpuDisp,
            unit: "%",
            hovered: hGpu != null,
            peak: hGpu != null ? fmtHms(hist.t[hGpu]) : pctPeak(st.gpu),
            lines: hGpu != null ? gpuLines(hist.gpuFreq[hGpu], hist.gpuPow[hGpu], hist.gpuEff[hGpu]) : gpuLines(m?.gpu_freq_mhz, m?.gpu_power, m?.gpu_scaled_ratio),
          },
          {
            key: "mem",
            label: this.t("memory"),
            color: "mem",
            value: memDisp == null ? null : memDisp / 100,
            display: memDisp,
            unit: "%",
            hovered: hMem != null,
            peak: hMem != null ? fmtHms(hist.t[hMem]) : pctPeak(st.mem),
            lines: hMem != null ? memLines(hist.memUsed[hMem], hist.memTotal[hMem], hist.memPress[hMem]) : memLines(mem?.ram_usage, mem?.ram_total, mem?.pressure_percent),
          },
          {
            key: "temp",
            label: this.t("temperature"),
            color: "temp",
            value: tempDisp != null ? tempDisp / 110 : 0,
            display: tempDisp,
            unit: "°C",
            hovered: hTemp != null,
            peak: hTemp != null ? fmtHms(hist.t[hTemp]) : peak(temp, FMT.int, " °C"),
            lines: tempLines,
          },
        ];
      },

      get sysPowerVal() {
        const sh = this.sparkHover;
        if (sh?.key === "power" && hist.t[sh.idx] != null) return hist.sys[sh.idx];
        return this.m?.sys_power;
      },

      get powerSubText() {
        const sh = this.sparkHover;
        if (sh?.key === "power" && hist.t[sh.idx] != null) {
          const chip = hist.chip[sh.idx];
          return `${fmtHms(hist.t[sh.idx])} · ${this.t("chip")} ${chip != null ? `${FMT.w(chip)} W` : "—"}`;
        }
        return this.t("sysOverChip");
      },

      get sysPeakText() {
        const s = this.kpiStats.sys;
        return `${this.t("peak")} ${s ? FMT.w(s.peak) : "—"} W`;
      },

      get powerParts() {
        const m = this.m;
        if (!m) return [];
        // 芯片内子项（macmon v0.12+ 的 chip_power 包含 CPU / GPU / ANE / RAM / DCS / Media）。
        // 只按 != null 过滤：由硬件机型决定是否上报，不会在帧间忽隐忽现导致列表跳动。
        const parts = [
          { key: "cpu", label: "CPU", color: "cpu", value: m.cpu_power },
          { key: "gpu", label: "GPU", color: "gpu", value: m.gpu_power },
          { key: "ane", label: "ANE", color: "ane", value: m.ane_power },
          { key: "ram", label: this.t("memory"), color: "mem", value: m.ram_power },
          { key: "dcs", label: this.t("dcs"), color: "ecpu", value: m.dcs_power },
          { key: "media", label: this.t("media"), color: "mcpu", value: m.media_power },
        ].filter((p) => p.value != null);
        const sum = parts.reduce((a, p) => a + p.value, 0);
        const hasDisplay = m.display_power != null;
        if (m.chip_power == null) {
          if (hasDisplay) parts.push({ key: "display", label: this.t("display"), color: "power", value: m.display_power });
          const used = sum + (hasDisplay ? m.display_power : 0);
          // 没有芯片总功耗就分不出芯片内外，退回一个笼统的"其余"，免得把芯片内的部分标成芯片外。
          if (m.sys_power != null && m.sys_power > used) {
            parts.push({ key: "rest", label: this.t("other"), color: "sys", value: m.sys_power - used });
          }
        } else {
          // 拆成两段而不是一个"其余"：卡片大数字是芯片功耗，芯片内各项要能加到它；
          // 芯片外（显示屏、SSD、供电损耗等）再补到整机，和顶部整机功耗对上。
          // 差值钳到 0 但始终保留这两项：采样错位时差值会在 0 附近来回，项数一变网格和比例条就跳。
          parts.push({ key: "chipOther", label: this.t("chipOther"), color: "sys", value: Math.max(0, m.chip_power - sum) });
          if (hasDisplay) {
            parts.push({ key: "display", label: this.t("display"), color: "power", value: m.display_power });
          }
          if (m.sys_power != null) {
            const offChip = m.sys_power - m.chip_power - (hasDisplay ? m.display_power : 0);
            parts.push({ key: "offChip", label: this.t("offChip"), color: "sys", dim: true, value: Math.max(0, offChip) });
          }
        }
        const total = parts.reduce((a, p) => a + p.value, 0) || 1;
        return parts.map((p) => ({
          ...p,
          share: p.value / total,
          // 芯片外用斜纹而不是降低透明度：浅色主题下半透明灰和空轨道几乎分不出来。
          bg: p.dim ? `repeating-linear-gradient(-45deg, var(--${p.color}) 0 2px, transparent 2px 4px)` : `var(--${p.color})`,
        }));
      },

      get pressureText() {
        return this.t("pressureLevels")[this.m?.memory?.pressure_level] ?? "—";
      },

      get pressureColor() {
        return ["mem", "power", "temp"][this.m?.memory?.pressure_level] ?? "mem";
      },

      get ioCards() {
        const m = this.m;
        const st = this.ioStats;
        const sh = this.sparkHover;
        const peak = (s) => `${this.t("peak")} ${s ? FMT.rate(s.peak) : "—"}`;
        const total = (s) => (s ? FMT.bytes(s.total) : "—");
        const hNet = sh?.key === "net" && hist.t[sh.idx] != null ? sh.idx : null;
        const hDisk = sh?.key === "disk" && hist.t[sh.idx] != null ? sh.idx : null;
        return [
          {
            key: "net",
            label: this.t("network"),
            nameA: this.t("download"),
            nameB: this.t("upload"),
            colorA: "cpu",
            colorB: "ane",
            a: hNet != null ? hist.netIn[hNet] : m?.net_in,
            b: hNet != null ? hist.netOut[hNet] : m?.net_out,
            sA: st.netIn,
            sB: st.netOut,
            hovered: hNet != null,
            footerLabel: hNet != null ? fmtHms(hist.t[hNet]) : this.t("windowTotal"),
          },
          {
            key: "disk",
            label: this.t("disk"),
            nameA: this.t("read"),
            nameB: this.t("write"),
            colorA: "mem",
            colorB: "power",
            a: hDisk != null ? hist.diskR[hDisk] : m?.disk_read,
            b: hDisk != null ? hist.diskW[hDisk] : m?.disk_write,
            sA: st.diskR,
            sB: st.diskW,
            hovered: hDisk != null,
            footerLabel: hDisk != null ? fmtHms(hist.t[hDisk]) : this.t("windowTotal"),
          },
        ].map((c) => ({ ...c, peakA: peak(c.sA), peakB: peak(c.sB), totalA: total(c.sA), totalB: total(c.sB) }));
      },

      get temps() {
        const t = this.m?.temp;
        return [
          { key: "cpu", label: this.t("cpuTemp"), value: t?.cpu_temp_avg, icon: "cpu", color: "cpu" },
          { key: "gpu", label: this.t("gpuTemp"), value: t?.gpu_temp_avg, icon: "gpu", color: "gpu" },
        ];
      },
    };
  });
});
