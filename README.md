# dsh-plugin-vibefit (v1.0.0)

嵌入 **DeepSeek Harness (`dsh` Web / Desktop)** `shell.overlay` 层的工位微康复健康伴侣插件。

## 核心特性
- **默认静音 + 连贯静音切换**：单小喇叭极简图标，默认处于静音态，通过原生 `<audio>.muted` 实时静音/恢复音量，绝不切断或重头播放音频。
- **内置真人女声教练音轨**：`assets/audio/` 目录已内置全套 10 节动作的神经网络女声领做完整音轨（`waist_1.mp3` ~ `eye_2.mp3`），无需任何外部语音 API Key。
- **两段式沉浸跟练界面**：弹出后先自动轮播 3 步动作要点导学卡（起始站/坐姿 → 发力酸胀点 → 避坑红线），导学结束自动隐藏文字进入纯净无遮挡示范 + 大字倒计时跟练态。
- **五大久坐痛点每日随机池**：覆盖**腰酸、肩周疼、手指僵硬、腿僵硬、眼睛干涩**（共 10 节动作，站立示范明确提示推椅站立，护眼模块原位坐姿远眺/温敷）。每次 AI 思考满 8s 随机抽 1 节未完成部位；中途关窗不计完成；5 大痛点全部完成后当日自动免打扰，并保留常驻胶囊供主动加练。

## 安装与联调方式
```bash
# 1. 可选：将公开运动库的 8 条站立连续示范动图拉取进本地 assets/gifs/ 彻底离线使用
node scripts/download-media.mjs

# 2. 挂载到 DeepSeek Harness Web Profile
dsh plugin --profile web add .
```
> 若配合本地 Coding Agent（如 Codex / Claude Code / DSH 自身）进行宿主联调，直接将本目录交给 Agent 执行本地 `dsh plugin` 挂载与环境校验即可。
