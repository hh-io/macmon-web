# CLAUDE.md

macmon 的自定义 Web 监控页：Go 单二进制（前端资源 `go:embed` 内嵌），按需拉起 `macmon pipe` 子进程采样，通过 SSE 推给浏览器。仅支持 Apple Silicon。用法见 README.md / README.zh-CN.md。

## 命令

```sh
make build        # go build -trimpath，产物 ./macmon-web（只需 Go，不依赖 bun）
go run .          # 开发运行；前端是 embed 的，改前端后要重启
make css-watch    # 改 index.html / app.js / input.css 时实时生成 CSS
make css          # 生成压缩版 web/dist/app.css——改过 Tailwind class 就必须跑并提交
gofmt -l . && go vet ./... && go test -race ./...   # 提交前检查（项目没有单独的 lint 配置）
curl -s 127.0.0.1:8000/api/json | jq   # 看一帧原始数据，确认字段名
```

## 结构

- `main.go`：flag 解析、HTTP 路由（`GET /` 静态、`/api/stream` SSE、`/api/json` 单帧快照、`/api/latency` 延迟历史）、优雅退出。
- `sampler.go`：`Sampler` 管理 macmon 子进程生命周期、订阅者广播和最近 5 分钟环形历史缓冲（SSE 连接时以 `history` 事件回放：帧里去掉 `soc`，前端重连带 `?since=` 只取增量；帧数上限按 `-interval` 计算，空闲停止时清空）。
- `prober.go`：可选的延迟探测（`-probe`），后台常驻、不随页面启停，历史以 JSON Lines 落盘，内存里按列存（`probeHistory`：共享时间轴 + 每目标一组切片，NaN 表示 null，不要改回每轮一个 map，30 天会多占二十多 MB），`/api/latency` 输出列式数据（含 `p50` / `min` / `max` / `lost` / `n` 及当前直连物理网卡 `physIface`；每个目标另带只存内存、不落盘的 `ip` / `lastErr` / `lastErrAt`，重启即清空）；域名入口 IP 变化只在新 IP 不在上一轮解析候选里时记日志（多 A 记录每次顺序会轮换，不能只比第一个）；窗口点数超过 `maxChartPoints` 时按桶聚合，汇总统计（平均 / P95 / 抖动 / 丢包）始终在服务端用原始数据算。
- `web/app.js`：Alpine 组件 `dash`、I18N 字典、uPlot 图表、自定义指令 `x-num` / `x-spin`。
- `web/index.html`：页面模板；`<head>` 里有一段内联脚本在首帧前解析主题并设置 `data-theme`，避免闪烁。
- `web/input.css`：Tailwind v4 入口 + CSS 变量（深色为 `:root` 默认，浅色在 `:root[data-theme="light"]`）。
- `web/vendor/`：Alpine / uPlot 本地副本，离线可用，不要改成 CDN。
- `launchd/macmon-web.plist.in`：只含固定配置，Label / 路径 / 参数由 Makefile 用 `plutil` 写入。

## 约定与易踩的坑

- **新增 web 下的文件要同步改 `main.go` 的 `//go:embed` 列表**，否则不会被打包。
- **`web/dist/app.css` 是提交进仓库的**，保证只有 Go 也能构建。`input.css` 用 `source(none)` + 显式 `@source`，只扫描 `index.html` 和 `app.js`；在别处拼 class 名不会被生成。
- 前端请求保持相对路径（`api/stream`，不带前导 `/`）。
- I18N：新增文案要在 `I18N.zh` 和 `I18N.en` 里同时加。偏好存 localStorage（`macmon-lang` / `macmon-theme`），读写都包 try/catch，失败退回默认。
- 主题逻辑分两处：`index.html` 头部脚本（首帧）和 `app.js` 的 `resolveTheme` / `setTheme`（运行时切换），改一处要对照另一处。标签页图标也在这两处跟着页面主题切（`favicon.svg` / `favicon-light.svg`），不要改成 SVG 内的 `prefers-color-scheme`，那只看系统设置。
- 图标：`icon.svg` 是不带圆角的方图（Safari 打包 Web App 时会自己裁成圆角方形），Dock 用的是浅色版。`icon-512.png` 由它导出：`resvg -w 512 -h 512 web/icon.svg web/icon-512.png`，改图标要一起重新导出；manifest 里同一张图同时标 any 和 maskable，所以图形要留在中心 80% 的安全区内。两个 favicon 是带圆角的同款。Safari Web App 的图标在添加时就固化进 `~/Applications/<名字>.app`（只存一张图），换图标后要删掉重新添加。`icon.svg` 必须保持纯白底（`#ffffff`）且不带半透明淡出面积填充或浅色光晕：背景渐变（如 `#ffffff`→`#edf1f6`）或半透明面积填充都会让 macOS `IconServices` 放弃前景/背景分离、深色模式下保持白底不变；端点半透明光晕则会在转深色后变成发白的实心圆环。
- `app.js` 的 `RECONNECT_MS` 与服务端 SSE `retry: 3000` 保持一致。
- Sampler 的并发不变量（改动前务必读懂注释）：
  - 状态全在 `mu` 下；`stop()` 和 `broadcast` 都在锁内，`broadcast` 先查 `ctx.Err()`，保证旧一轮采样不会写入数据。
  - 订阅通道只缓冲 1 帧，慢客户端丢旧帧，不阻塞其他人。
  - idle 定时器回调里要核对 `s.idleTimer == t`，因为已触发的旧定时器 `Stop()` 拦不住。
  - 新一轮启动时清空 `latest` / `lastErr`，不把过期数据推给新客户端。
  - Scanner 出错时要先 Kill 子进程再 Wait，否则 macmon 阻塞在写满的管道上。
- 延迟探测的 direct 模式必须绑定物理网卡（`IP_BOUND_IF`）并用该网卡的 DNS 解析：TUN 代理会在本地完成所有 TCP 握手（任何地址都约 1ms），系统 DNS 在 fake-ip 模式下返回 198.18.x.x。验证探测结果时拿一个不可路由地址（如 `10.255.255.1:9`）当对照，它必须全部丢包。另外 Claude Code 沙箱里的网络也被代理接管，测延迟要在沙箱外跑。
- CPU 卡排版全在 `coreLayout`（只看簇数、核数、die 和 `coreGridW`，不看芯片型号）：每簇按 die 分行，按最小格宽把各簇像文字一样排行，再把统一格宽放大到最满的一行刚好铺满；多 die 或超过 `CORE_MANY` 核切紧凑并独占一行（`manyCores`）。`CORE_GAP_PX` / `CORE_TIER_GAP_PX` / `CORE_DIE_LABEL_PX` 要和模板里的 `gap-1.5` / `gap-x-5` / `w-6` 对应，`CORE_CELL_MIN_PX` 由 `.core-cell` 左右内边距和格子首行「P10 100%」的宽度决定，改一边要改另一边；簇标题不折行（折行会让同一行各簇的格子错开），放不下时先省最高频率、再截断簇名。格子底色由 `coreHeat` 内联，`.core-cell` 不要加 background-color 过渡（每秒都变，会逐帧重绘）。
- 延迟数据不进 Alpine 响应式（`lat` 在模块作用域），模板里用 `latVer` 计数触发重算；延迟图在单独的 `latCharts` 里（每个目标一张、`cursor.sync` 同步光标），不要放进 `charts` 数组，否则每帧 macmon 数据都会 setData 一遍上万个点。目标增减时要等 Alpine 渲染出新的 `[data-lat-chart]` 容器（`$nextTick`）再 `rebuildLatChart`。
- 延迟图的点可能是聚合过的：每点的探测次数看 `n[i]`、点距看 `lat.step`，不要用 `lat.count` / `lat.interval` 代替；拖选放大（`attachLatBrush`）直接改 DOM，不经过 Alpine，选区画在外层 `latBox` 上、纵向覆盖所有行。x 轴刻度不在 uPlot 里画，由 `latAxisTicks` 在最后一行下方用 DOM 给出，状态条和刻度左边让出 `LAT_Y_AXIS_W`、图表右边距为 0，才能和绘图区对齐。
- 延迟曲线画的是前端滑动中位数 `s.trend`（窗口按像素密度定，`latData(width)` 计算，宽度变化要重算）；原始 `s.p50` 不再画成淡线（上千个点挤在几百像素里就是一片毛刺），而是 `drawBand` 分桶画 P25–P75 色带（桶宽至少 4 px，点稀时放宽到平均每桶约 5 个点，否则色带会碎），高出趋势的点由 `drawSpikes` 画成散点、超出量程的在顶边画三角。y 轴是线性的，范围取原始值 P1–P99 并装下整条趋势线，跨度不足 `LAT_MIN_SPAN_MS` / 中位数 × `LAT_MIN_SPAN_RATIO` 时补齐（`latRowRange`），不要改回按最小 / 最大值或对数刻度，否则 0.1 ms 的抖动又会占满一行。
- 延迟悬停气泡只在鼠标所在的行显示（`latTipSi` / `latTipRow`，靠 `u.over` 的 pointerenter / pointerleave 维护）：内容由 Alpine 的 `latTip` 渲染，位置由 `placeLatTip` 在 setCursor 里直接写 `transform`；气泡外层不要绑字符串形式的 `:style`，会冲掉 `x-show` 的 display 和这里写的 transform。光标圆点由 `placeRawPoint` 覆盖到原始值位置，各行大数字悬停时也显示原始值。
- GPU 开销：rAF 和 CSS 过渡跟随显示器刷新率（165Hz 屏上 Safari 也约 160 帧/秒），每秒一帧数据会让所有过渡逐帧重绘。动画尽量只动 `transform` / `opacity`（进度条用 translateX/scaleX，不要过渡 `width`）；JS 逐帧改 DOM 要限帧（见 `NUM_FRAME_MS`）；卡片不要加 `backdrop-filter`，否则每次重绘都要重算模糊。验证时用 macmon 的 `gpu_power` 在页面可见、其他 app 关闭的情况下交替对比。
- 更新正在跑的 LaunchAgent：`make build && launchctl kickstart -k gui/$(id -u)/local.macmon-web`。不要随手重跑 `make install-agent`：它按 Makefile 的 `ADDR` / `PROBE` 重写 plist，不带上原参数就会把已装的监听地址和探测目标冲掉（现有参数用 `plutil -extract ProgramArguments json -o - ~/Library/LaunchAgents/local.macmon-web.plist` 查）。二进制一变，kickstart 后头一次启动会被 AMFI 拒掉（`launchctl print` 里是 `OS_REASON_CODESIGNING | Launch Constraint Violation`）：后台任务管理给这个 agent 记的启动约束还对着旧二进制，约 10 秒后 `backgroundtaskmanagementd` 让旧登记失效，launchd 自动重新拉起，所以等 15 秒左右再看 8000 端口，别急着当成故障去删文件或重装。
- 找不到 macmon 时服务不退出，错误经 SSE `status` 事件推到页面。
- 代码注释用中文、只写 WHY；Go 日志用 `log/slog`，key 用英文小写。
- 改了用法 / 参数 / 接口时，`README.md`（英文）和 `README.zh-CN.md` 两份都要更新。
