# 开发说明

基于 Electron（原生 JS，无前端框架）。安装和功能介绍见 [README](../README.md)。

## 目录结构

```text
pet3/
  package.json                 # Electron ^45 配置与启动脚本
  main/
    main.js                    # 单实例锁、托盘、控制面板窗口、IPC 注册与安全校验
    settings.js                # userData/settings.json 读写（v3 迁移与默认值、密文隔离）
    stage.js                   # 角色配置解析、素材目录扫描、三角色透明窗口与拖拽管理
    sources.js                 # 外部状态源统一协调（Claude Code、agy / Antigravity 与小肥鱼）
    antigravity-source.js      # 判断 Antigravity 桌面版是否在干活
    fish-source.js             # 小肥鱼外部源：DeepSeek Harness JSONL 增量读取 + 余额 API
    usage-parser.js            # agy.exe usage 输出解析器（复用自 gemini-pet）
    festivals.js               # 公历/农历节日区间判断（供主进程导演「节日同框」复用）
    director.js                # 多角色互动导演：剧本解释器、60fps 水平走动、打断与历史记录
    foreground.js              # 基于 koffi 的前台窗口与全屏状态按需检测模块
    auto-dnd.js                # 全屏时自动勿扰（连续两次确认，独立运行时状态）
    ai-chat.js                 # 三角色独立后端 AI 聊天与悬浮输入窗管理
    ocr.js                     # 屏幕框选截屏 + Windows 本地 OCR + 结果编辑窗
    fps-monitor.js             # PresentMon 全屏游戏 FPS / 1% Low 监测与穿透角标
  preload/
    pet-preload.js             # 角色窗口最小权限 IPC 桥接（含剧情与聊天通道）
    panel-preload.js           # 控制面板最小权限 IPC 桥接
    chat-input-preload.js      # 聊天小输入窗 preload（仅暴露 send / close）
    ocr-overlay-preload.js     # OCR 框选遮罩 preload
    ocr-result-preload.js      # OCR 结果小窗 preload
    fps-overlay-preload.js     # FPS 角标浮窗 preload
  characters/
    claudia.json               # Claudia 角色配置（含 chatPersona 人设）
    gemini.json                # 吉米乃角色配置（含 chatPersona 人设）
    fish.json                  # 小肥鱼角色配置（含 chatPersona 人设）
    scenes.json                # 声明式多角色互动剧情定义（6 大剧情 + 6 种偶遇变体）
    dialogues.json             # 三人分人设中文台词库与互称表
  renderer/
    shared/
      video-player.js          # 双缓冲 <video> 播放器、crop 缩放、镜像与 hitbox 判定、音效同步
      poses.js                 # 三角色共用状态机、剧情 hold/release、聊天与自动勿扰响应
    pet/
      index.html  pet.js  pet.css      # 透明角色窗口（以 ?id=claudia|gemini|fish 区分）
    panel/
      index.html  panel.js  panel.css  # 控制面板（总览/角色/互动/动作库/聊天与工具/连接/设置/关于）
    chat-input/                # 独立无边框聊天输入浮窗
    ocr-overlay/               # 全屏透明暗色 OCR 框选遮罩
    ocr-result/                # OCR 结果可编辑浮窗（复制 / 交给角色解释翻译）
    fps-overlay/               # 点击穿透的屏幕角落 FPS 角标浮窗
  tools/
    ocr.ps1                    # Windows.Media.Ocr 本地离线识别脚本
    make-sounds.js             # 由吉米乃的音效生成 Claudia、小肥鱼的音效（需要带 rubberband 的 ffmpeg；改完时间轴重跑即可）
  vendor/
    presentmon/                # Intel PresentMon-2.6.0-x64.exe 及 MIT 许可
  assets/                      # 素材目录（透明 VP9 WebM、音频、步幅曲线、托盘图标）
```

## 角色配置格式（`characters/<id>.json`）

```json
{
  "id": "claudia",
  "name": "Claudia",
  "accent": "#e8a33d",
  "assetDir": "assets/claudia/anim",
  "audioDir": null,
  "canvas": [640, 360],
  "fps": 12,
  "crop": [145, 0, 505, 360],
  "hitbox": [[206, 40, 444, 182], [212, 175, 438, 326]],
  "noMirror": ["写代码", "吃Token"],
  "poses": {
    "idle":      { "clips": ["待机呼吸休闲"], "loop": true },
    "pat":       { "clips": ["点击回应-元气挥手"], "once": true },
    "searching": { "clips": ["查资料-扫读翻页"], "to": 67, "cycle": [42, 67], "exit": { "from": 68, "to": 96 } }
  },
  "idlePools": { "talent": ["juggle", "cards"], "fidget": ["look", "tap"] },
  "lines": { "idle": ["…"], "pat": ["…"] },
  "clipLines": { "点击回应-元气挥手": ["…"] }
}
```

### 字段说明

- `crop` / `hitbox`: 基于 `640×360` 源画布坐标系的裁剪与点击命中区；水平镜像（`scaleX(-1)`）时自动同步翻转命中坐标，透明区保持鼠标穿透。
- `noMirror`: 禁止水平镜像的片段名（如含文字的写代码、碎碎念、写福字等），素材默认朝左。
- `poses[name]`: 支持显式 `clips` 数组或动态扫描字段 `clipDir`（`"*"` 为全目录扫描）/ `clipKeywords` / `preferKeywordOrder` / `clipExcludeKeywords` / `fallbackDir`；支持 `from` / `to` / `loop` / `once` / `cycle` / `exit` / `ms`。

## 多角色互动剧情系统

所有跨角色联动由主进程 `main/director.js` 统一调度，渲染进程只执行 `scene:hold`、`scene:play`、`scene:say`、`scene:face`、`scene:release` 指令并在片段结束时回报 `scene:clip-ended`。

- **走动与镜像**：移动跟着走路片段走。角色 JSON 里每个走路动作写明 `from`（开始播放帧）、`moveFrom`（开始迈步帧）、`cycle`（迈步循环）、`exit.from`（转回正面）和 `groundPx`（迈步时每帧的地面位移，640 宽视频像素，按“贴地脚在地面坐标里不动”标定）。流程：先播转身（窗口不动）→ 迈步循环时按 `groundPx × fps × 窗口宽/640 × 步伐倍率` 匀速平移 → 到点播转回正面。平移用 `setBounds` 固定宽高（缩放屏上反复 `setPosition` 会让窗口变大）。默认只用螃蟹步和漂浮踏步，路程按走路速度超过 12 秒才改用奔跑；往右走自动镜像，结束后保存新坐标。面板「走动速度」是步伐倍率（0.5×~1.5×），会同时改变动画播放速度和移动速度。
- **自己溜达**：面板「互动 → 自己溜达」四档（关闭 / 偶尔 100~200 秒 / 适中 40~90 秒 / 常常 15~40 秒，默认适中）。到点随机挑一位空闲角色，在屏幕内左右走一段（最远约 2.5 个身位），终点避开其他角色；不记入演出历史，免打扰时暂停，点击或拖拽可打断。
- **打断与互斥**：同一时间仅演一个剧情；勿扰模式、角色隐藏或外部工作中不拉入闲聊剧场（派活小剧场中若 Claudia 正在工作则只说话不打断动作）；点击或拖拽任一参演角色立即结束剧情并释放全员。
- **内置 6 大剧情**（均可在控制面板「互动」页单独开关或点击「立即上演」）：
  1. `delegate_theater`（派活小剧场）：`agy.exe` 启动/结束时 Claudia 派活、吉米乃接活交差、小肥鱼偶发吃瓜。
  2. `walk_and_meet`（走动和偶遇）：按基础 4~8 分钟 ÷ 互动频率，随机空闲角色走近同伴，随机上演打招呼、吃东西、才艺、抢零食、下五子棋、深度思考比赛之一（不连续重复）。
  3. `poke_tease`（戳一个，旁边的吐槽）：某角色被连点触发 `pout` 时，旁观空闲角色 60% 概率反应并吐槽/安慰。
  4. `festival_together`（节日同框）：节日当天启动后 10 秒及当日首次空闲时全员同步祝福（每日最多 2 次）。
  5. `quota_link`（额度/余额联动）：Claude < 20%、Gemini < 20% 或 DeepSeek < 3 元时抱怨 + 同伴安慰（每种状况每 3 小时最多 1 次）。
  6. `sleep_contagion`（睡觉传染）：某角色睡着后，其他空闲角色 50% 概率在 1~3 分钟内打哈欠。

### `characters/scenes.json` 与 `characters/dialogues.json` 格式

新增剧情或台词无需改动代码，直接编辑这两个 JSON 文件即可：

- **`scenes.json`**：定义 `scenes` 数组，每项包含 `id`、`name`、`settingKey`、`description` 与 `steps`（或 `phases` / `variants`）。单步支持：
  - `who`: 角色 ID（`claudia`/`gemini`/`fish`）或占位符（`$actorA`/`$actorB`/`$target`/`$reactor`/`$allVisible`）
  - `walkTo`: 目标角色占位符（执行水平移动与面对面转向）
  - `face`: `"left"` / `"right"` / `"toward:<目标>"`
  - `pose` / `fallbackPose` / `clip`: 姿态名或动态选择器（`@pool:food`、`@pool:talent`、`@festival`、`@quotaLow`）
  - `line` / `say`: 文本或 `@dlg:<台词键>`
  - `wait`: 毫秒数、`"end"`（等片段播完）或 `"bubble"`（1.5~2.5 秒对白间隔）
  - `parallel` / `onlyIfIdle` / `optional` / `chance`: 并行、忙碌时仅说话、可选角色、触发概率
- **`dialogues.json`**：定义 `callNames`（各角色对同伴的专属称呼，替换台词中的 `{other}`）以及 `lines[key][charId]` 台词数组（同键下自动避免连续重复）。

## 提醒与专注

`main/reminders.js` 负责专注计时和喝水 / 起身提醒，台词与动作在 `characters/reminders.json`。优先让空闲的在场角色开口，没人在场时用系统通知；专注、勿扰和全屏时先攒着。设置在 `settings.reminders`。

控制面板隐藏 60 秒后会销毁以释放内存，再次打开时重建。

## 外部状态连接与安全

- **Claudia ← Claude Code**：每 0.5 秒检查 `%USERPROFILE%\.claudia\state\claude-state.json`，文件变了才重新读取（超过 2 分钟未更新视为空闲），并读取 `claude-quota.json` 展示 5 小时 / 本周额度条。
- **吉米乃 ← agy**：通过 `execFile` 调用 `agy.exe usage`（自动查找：环境变量 `PET3_AGY_EXE` → `%LOCALAPPDATA%\agy\bin` → `PATH`）（最多每 5 分钟自动查询一次 + 支持手动查）并每 5 秒用 `main/win-process.js`（koffi 直接查询系统，失败才退回 `tasklist.exe`）检测 `agy.exe` 进程状态（查额度触发的短暂进程会被 `ignoreProcUntil` 过滤，不误判为派活）。
- **吉米乃 ← Antigravity 桌面版**：每 2.5 秒看一次 `%USERPROFILE%\.gemini\antigravity\conversations\*.db-wal`，10 分钟内写过且 `Antigravity.exe` 在运行时，才只读打开对应数据库，取 `steps` 表最后一步的 `step_type` 和 `status`：模型回复（15）已完成 / 出错或被取消就是空闲，其余算在干活（工具跑完等模型接话最多算 2 分钟，没做完的步骤最多算 10 分钟）。和 `agy` 合并成 `gemini-work` 事件驱动吉米乃；派活小剧场只认 `agy`（`gemini-process` 事件）。
- **小肥鱼 ← DeepSeek**：
  - **DSH 工作状态**：每 0.5 秒增量读取 `%APPDATA%\dsh-pet-bridge\dsh-*.jsonl`（兼容旧版 `dsh.jsonl`），启动时定位到文件末尾不回放历史，文件轮转截断时自动从头读取；超过 2 分钟无新事件回退空闲。
  - **DeepSeek 余额**：在控制面板「连接」页填写 DeepSeek API Key，主进程调用 Electron `safeStorage.encryptString` 加密后以 base64 写入设置（`safeStorage` 不可用时拒绝保存），**密文与明文均绝不回传给渲染进程或写入日志**。使用 `net.fetch` 请求 `GET https://api.deepseek.com/user/balance`（15 秒超时），默认每 30 分钟查询一次（面板可调 10~240 分钟），并支持自定义余额档位阈值与右键「查余额」。未设置 Key 时只读兜底 `%APPDATA%\dsh-pet-standalone-webm-chat\balance_cache.json` 并标注旧版缓存时间。
- **安全约束**：所有窗口启用 `contextIsolation: true`、`nodeIntegration: false`、`sandbox: true`，禁用导航与弹窗，严格配置 CSP；主进程校验所有 IPC 的角色 ID、动作名、剧情 ID 白名单与聊天消息长度上限（2000 字），防路径穿越；所有外部程序均通过 `execFile` / `spawn`（禁用 shell）调用。

## 第三阶段：扩展功能（默认全部关闭）

所有扩展功能在控制面板「聊天与工具」页按需开启，关闭时不启动任何子进程、定时器或全局快捷键，开关切换立即生效：

- **AI 聊天（`extensions.aiChat`）**：
  - 双击角色或右键「和 XX 聊天…」弹出独立置顶输入浮窗（Enter 发送、Esc/失焦关闭）；等待时角色进入思考姿态，聊天期间导演将其视为忙不打扰。
  - 三位角色各自连接独立后端并保留最近 8 轮内存对话（不落盘，支持右键或面板清空）：
    - **Claudia**：通过 `claude.exe`（`--tools "" --no-session-persistence --settings '{"disableAllHooks":true}'`，消息由 stdin 传入，人设用 `--append-system-prompt` 追加；模型默认跟随 Claude 命令行设置，面板可选 `haiku` / `sonnet`），用的是 Claude 命令行登录的账号额度。
    - **吉米乃**：通过 `agy.exe -p ... --disable-slash-commands`（自身 PID 登记豁免，不误触发「派活小剧场」），使用 Google AI Pro 额度。
    - **小肥鱼**：主进程通过 `net.fetch` 调用 DeepSeek `deepseek-chat` 接口（复用已加密保存的 DeepSeek API Key，按用量计费）。
  - 角色气泡支持长文本滚动与按字数自适应停留时长（上限 20 秒，鼠标悬停暂停倒计时）。
- **文字识别（`extensions.ocr`）**：
  - 支持全局快捷键（默认 `Ctrl+Alt+O`，面板可改并检测占用冲突）或右键「框选识别文字」。
  - 框选后先关闭遮罩并临时隐藏重叠桌宠，等待画面稳定后通过 `desktopCapturer` 物理分辨率裁剪，调用本地 `tools/ocr.ps1`（Windows.Media.Ocr，支持中文 / 日文 / 英文离线识别），识别后清理临时文件。
  - 自动复制结果到剪贴板并弹出可编辑结果小窗，支持一键复制或交给角色解释/翻译。
- **游戏帧率监测（`extensions.fpsMonitor`）**：
  - 开启后每 2 秒通过 `koffi` 检测全屏前台进程（排除自身），自动对目标 PID 启动 `vendor/presentmon/PresentMon-2.6.0-x64.exe` 解析 `MsBetweenPresents` 帧时间，滑动 1 秒窗口计算实时 FPS 与 1% Low。
  - 在全屏程序所在屏幕角落（默认右上，面板可选左上/右上，距边 12px）显示点击穿透角标 `FPS 144 · 1% 98`。
  - 若缺少系统性能计数权限（`Performance Log Users`），面板自动提示授权命令并提供「复制命令」与「重新检测」。
- **全屏时自动勿扰（`extensions.autoDndFullscreen`）**：
  - 与帧率监测共用 `main/foreground.js` 检测模块；通过 `SHQueryUserNotificationState` 连续两次确认全屏/演示状态后进入运行时 `autoDnd`（自动隐藏桌宠并暂停互动，不改动手动「勿扰模式」开关），退出全屏连续两次确认后自动恢复，托盘与面板提示「全屏中，已自动隐藏」。
