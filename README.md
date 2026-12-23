# 三人桌宠 pet3（Claudia · 吉米乃 · 小肥鱼）

住在 Windows 桌面上的三只透明桌宠，会自己溜达、互相串门聊天，还会跟着你的 AI 工具一起干活。

> **非官方同人项目，免费、非商用**，与 Anthropic、Google、DeepSeek 均无关联。
> **角色形象和动作素材不是本项目原创**，来自下面这些作者的作品。

## 致谢：这些内容来自其他作者

| 内容 | 作者与来源 | 许可 |
|---|---|---|
| Claudia 的立绘和设定 | [lokicorvus/crosspet](https://github.com/lokicorvus/crosspet) | CC BY-NC-SA 4.0 |
| Claudia 的动作 | hunmer，[hunmer/aboutme-pets](https://github.com/hunmer/aboutme-pets)（`pets/claude`）；视频转换和部分新增动作来自 [kirito1207/claudia-pet](https://github.com/kirito1207/claudia-pet) | CC BY-NC-SA 4.0 |
| 吉米乃的动作和音效 | hunmer，[hunmer/aboutme-pets](https://github.com/hunmer/aboutme-pets)（`pets/gemini`）；立绘来自 [lokicorvus/crosspet](https://github.com/lokicorvus/crosspet) | CC BY-NC-SA 4.0 |
| Claudia 和小肥鱼的音效 | 由上面吉米乃的音效（hunmer）变调、剪辑、重新编排而成，部分动作音效由程序合成 | CC BY-NC-SA 4.0 |
| 小肥鱼的动画 | [PC2005-cloud/dsh-pet](https://github.com/PC2005-cloud/dsh-pet) | CC BY-NC-SA 4.0 |
| 小肥鱼的形象「大肥鱼」 | 原型「溟月」：B 站 [@上善无形](https://space.bilibili.com/4456176)；女仆鲸鱼娘设计：B 站 [@ZipZipPipe](https://space.bilibili.com/4168597) | CC BY-NC-SA 4.0，[不可以任何形式商业化](https://www.bilibili.com/opus/1247156596114456581) |
| Claude Code 联动插件 | 改自 CrossPet 和 claudia-pet | MIT |
| DeepSeek Harness 桥接插件 | dsh-pet | MIT |
| 帧率采集、系统接口 | [Intel PresentMon](https://github.com/GameTechDev/PresentMon)、[koffi](https://koffi.dev) | MIT |

本项目做的是：把三个角色整合进同一个程序，加上统一的控制面板、角色互动、走动和扩展功能。完整的来源和许可见 [NOTICE.md](NOTICE.md)。

感谢以上每一位作者。如果你是权利人，对使用方式有异议，请提 Issue，我们会尽快修改或移除。

## 功能

**桌面陪伴**
- 三个角色共 360 多段透明动画，可以分别显示、隐藏和调整
- 三个人各有自己的声音：Claudia 温和低沉，吉米乃清甜，小肥鱼稚嫩活泼（默认静音，可分别打开和调音量）
- 点一下会回应，连点会生气，可以拖着走，久了没人理会打盹
- 空闲时自己在屏幕上溜达，步子和移动速度对得上；频率和速度可调
- 按时段问候，节日有专属动作
- **专注计时**：专注时她们安静待着，到点叫你休息
- **喝水、起身提醒**：由她们开口提醒，离开座位会重新计时（默认关闭）
- 可设一个快捷键，一键全部藏起来或叫回来（默认关闭）

**角色互动小剧场**
- **派活小剧场**：Claudia 派活给吉米乃，吉米乃干完交差
- **走动和偶遇**：走到同伴身边打招呼、吃东西、抢零食、下五子棋
- **戳一个，旁边的吐槽**：把一个戳生气了，旁边的会来吐槽或安慰
- **节日同框**、**额度告急**、**哈欠会传染**
- 每个剧情都能单独开关，也能在面板里点「演一段」

**跟着 AI 工具干活**（可选，见下方「联动」）
- Claudia 跟随 Claude Code：读文件、写代码、跑命令时换上对应动作，并显示额度
- 吉米乃跟随 Antigravity 桌面版和命令行（`agy`），并显示额度
- 小肥鱼跟随 DeepSeek Harness，并能查 DeepSeek 余额

**扩展功能**（默认全部关闭）
- **AI 聊天**：三个角色各用各的模型，使用你自己的账号或 Key
- **文字识别**：框选屏幕识别中、日、英文，识别在本机完成
- **游戏帧率**：全屏游戏时在角落显示 FPS 和 1% Low
- **全屏自动勿扰**：全屏时自动隐藏

## 安装

1. 在 [Releases](../../releases) 下载 `pet3-setup-<版本>.exe`（Windows 10/11 64 位，装好约占 780 MB）。
2. 双击安装。安装程序没有代码签名，Windows 可能提示「已保护你的电脑」，点「更多信息 → 仍要运行」即可继续。
3. 启动后角色出现在屏幕右下角。左键点托盘图标打开控制面板，右键可以全部隐藏、开勿扰或退出。

## 联动（可选）

不做下面的设置也能正常使用，只是少了跟随 AI 工具工作的动作。聊天用的是你自己的账号或 Key。

- **Claudia 跟随 Claude Code**：在 `%USERPROFILE%\.claude\settings.json` 的 `env` 里加入插件目录（换成你的安装位置，保留原有的其他设置），然后新开一个 Claude Code 会话：

  ```json
  {
    "env": {
      "CLAUDE_CODE_PLUGIN_DIRS": "C:\\你的安装目录\\resources\\app\\integrations\\claudia-plugin"
    }
  }
  ```

  插件只在本机 `%USERPROFILE%\.claudia\state` 写当前动作、工具名、会话编号和额度百分比，不写对话内容。卸载桌宠前请先删掉这一项。
- **吉米乃跟随 Antigravity**：不用设置。桌面版里的 AI 干活时她会跟着忙，只是开着窗口不算；命令行 `agy` 会自动查找，额度也由它查询。判断桌面版状态时只读对话最后一步的类型和状态，不读对话内容。
- **小肥鱼跟随 DeepSeek Harness**：读取 `%APPDATA%\dsh-pet-bridge` 里的事件文件，由 [dsh-pet](https://github.com/PC2005-cloud/dsh-pet) 的桥接插件写入；插件副本在 `integrations/dsh-pet-bridge`，接入方法请参考 dsh-pet 的说明。
- **小肥鱼查余额和聊天**：在控制面板「连接」页填自己的 DeepSeek API Key，加密后只保存在本机。

## 从源码启动

```bash
npm install
npm start
npm run dist   # 生成安装程序到 dist/
```

目录结构、角色配置和剧情格式见 [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md)。

## 许可

- **程序代码**：MIT，见 [LICENSE](LICENSE)。**不包含**角色素材。
- **角色素材（`assets/`）**：CC BY-NC-SA 4.0，须署名、不得商用、改编后以相同协议分享。
