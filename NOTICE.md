# 来源、署名与许可

pet3（三人桌宠）是**非官方同人项目，免费、非商用**。

## 角色素材（`assets/`）：CC BY-NC-SA 4.0

许可全文：<https://creativecommons.org/licenses/by-nc-sa/4.0/deed.zh-hans>。转载和改编须署名、不得商用，并以相同协议分享。

| 角色 | 来源与作者 | 说明 |
|---|---|---|
| Claudia | 立绘与设定：[lokicorvus/crosspet](https://github.com/lokicorvus/crosspet)；动作：hunmer，[hunmer/aboutme-pets](https://github.com/hunmer/aboutme-pets)（`pets/claude`）；视频转换与部分新增动作：[kirito1207/claudia-pet](https://github.com/kirito1207/claudia-pet) | 上游完整说明见 `assets/claudia/NOTICE.source.md`。Clawd 形象的权利归 Anthropic |
| 吉米乃 | 动作与音效：hunmer，[hunmer/aboutme-pets](https://github.com/hunmer/aboutme-pets)（`pets/gemini`）；立绘：[lokicorvus/crosspet](https://github.com/lokicorvus/crosspet) | 见 `assets/gemini/LICENSE.md` |
| 小肥鱼 | 动画：[PC2005-cloud/dsh-pet](https://github.com/PC2005-cloud/dsh-pet)；形象「大肥鱼」：原型「溟月」出自 B 站 [@上善无形](https://space.bilibili.com/4456176)，女仆鲸鱼娘设计出自 B 站 [@ZipZipPipe](https://space.bilibili.com/4168597) | [形象授权声明](https://www.bilibili.com/opus/1247156596114456581)：不可以任何形式商业化 |

本项目的改动：转换为透明 WebM、裁剪显示范围、分段循环播放、镜像与缩放；画面内容不变。`assets/app/` 的图标和面板头像（`portrait-*.webp`，截自各角色的待机动画）沿用同一许可。

**Claudia 和小肥鱼的音效**（`assets/claudia/audio/`、`assets/fish/audio/`）不是上游自带的，是本项目用 `tools/make-sounds.js` 由吉米乃的音效（hunmer，aboutme-pets）变调、剪辑、重新编排而成，部分动作音效由程序合成。同样遵循 CC BY-NC-SA 4.0。

## 代码：MIT

见 [LICENSE](LICENSE)。`integrations/claudia-plugin` 改自 CrossPet / claudia-pet，`integrations/dsh-pet-bridge` 来自 dsh-pet，均为 MIT。

## 第三方组件

- [Electron](https://github.com/electron/electron)：MIT（发布包内附 Electron 与 Chromium 的许可文件）
- [koffi](https://koffi.dev)：MIT
- [Intel PresentMon](https://github.com/GameTechDev/PresentMon)：MIT，见 `vendor/presentmon/LICENSE.txt`

## 商标

Claude、Gemini、DeepSeek 等名称是各自公司的商标，仅用于指代对应产品。本项目与 Anthropic、Google、DeepSeek 无关，也未获其认可或赞助。

如果你是上述作品的作者或权利人，对使用方式有异议，请提 Issue，我们会尽快修改或移除。
