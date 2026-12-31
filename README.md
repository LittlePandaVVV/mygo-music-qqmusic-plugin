# mygo-music-qqmusic-plugin

面向 [MyGo Music](https://github.com/egoist/mygo-music)（`0.1.23+`）的 QQ 音乐纯 JavaScript 插件，直连 QQ 音乐接口，无需启动外部服务，跨平台通用。

## 安装方式

- **插件市场搜索**：在 MyGo Music 侧边栏「插件」页直接搜索安装。
- **一键安装链接**：[在 MyGo Music 中安装](mygo-music://install-plugin?repo=LittlePandaVVV/mygo-music-qqmusic-plugin)（或通过插件页右上角 `+ > 从 GitHub 安装`，输入 `LittlePandaVVV/mygo-music-qqmusic-plugin`）。
- **本地安装**：下载最新 [Release](https://github.com/LittlePandaVVV/mygo-music-qqmusic-plugin/releases/latest) 中的 `.zip` 文件，在插件页 `+ > 从文件安装…` 导入；或 clone 后选择 `dist/` 文件夹安装。

## 主要特性

- **流畅取流与播放加速**：
  - 曲目元数据 LRU 缓存（切歌跳过冗余详情请求），按曲目实际音质跳过无效探测。
  - 多 CDN 节点自动探测与 `GetCdnDispatch` 调度，内置 `aqqmusic.tc.qq.com` / `sjy6` 容灾。
  - 零额外往返的 ReplayGain 音量均衡（随路拉取 `volume` 并 30 天持久化缓存，开箱适配 MyGo Music 原生「音量均衡」）。
  - 在 MyGo Music 播放设置选「无损」时，对有母带资源的曲目自动探测 24-bit Hi-Res FLAC（带连续失败 30 分钟熔断防卡顿，平滑回退标准无损）。
  - 纯 32 位查表高速 QRC 逐字歌词解密（较旧版 `BigInt` 提速 11x–56x）+ 64 首歌词 LRU 缓存，消除切歌卡顿。
  - 大歌单与「我喜欢」4 并发分页预取。
- **完整页面与原版 QQ 音乐视觉适配**：
  - **精简 5 项原版侧边栏**：`推荐 / 音乐馆 / 电台 / 收藏的专辑 / 已购音乐`，并将「我喜欢的音乐」作为固定歌单置顶至「我的歌单」。
  - **推荐首页（纯个性化）**：每日推荐黑胶动效大卡（优先可播与高清封面取色保护）、3 组 × 6 首原生单曲行个性化歌曲推荐（支持右上角「查看全部」直达完整曲目与持久化缓存兜底），以及带播放量/推荐语的今日为你推荐歌单，与音乐馆零重叠。
  - **音乐馆（纯公共发现）**：聚合探索频道（歌单广场、排行榜、歌手、新歌首发、新碟首发、热门搜索）、新歌首发（6 大语种分区）、新碟首发（5 大地区分区）、热门歌手（地区筛选 + 圆形头像网格）与巅峰榜速览。
  - **歌单广场与排行榜**：置顶「官方歌单（ID 3317，含 12 个细分子分类）」、「编辑精选」与全部分类目录；榜单卡片补齐更新周期与 TOP1/热度预览，全站清洗 `<br>` 与 HTML 实体，并将专辑/歌手/单曲封面按资源类型升至 `800×800`（排行榜封面保持 `500×500` 防 404）。
  - **官方电台与个人主页**：原生动态电台大卡（默认「猜你喜欢」，不显示顶部切换条）下方完整呈现 QQ 音乐全量官方电台卡片网格（附分类与在听人数）；个人主页展示会员等级与到期日、资产统计、最近播放（云端 + 本地闭环）、自建/收藏歌单与已购音乐，无版权曲目置灰。
  - **登录与互动**：支持 QQ / 微信扫码登录（原生下拉选择 + QQ / 微信会话自动静默续期与冷启动状态恢复）；热评 + 最新评论、评论点赞/取消点赞，以及播放记录自动云端上报。

## 开源协议与版权声明（AGPL-3.0）

本项目遵循 **GNU Affero General Public License v3.0（[LICENSE](LICENSE)）** 开源。

### 上游归属与修改记录（AGPL-3.0 第 5(a) 条）

- 本仓库衍生自 [Amamiya23/mygo-music-qq-plugin](https://github.com/Amamiya23/mygo-music-qq-plugin)（AGPL-3.0），完整保留原有 Git 提交历史与原作者版权归属。
- 本仓库部分接口调用与播放/浏览优化移植或参考自 [Amamiya23/Lilt](https://github.com/Amamiya23/Lilt)（AGPL-3.0）。
- **主要修改记录（2026-12-27，`v0.4.0`）**：重写 QRC 三重 DES 解密为 32 位查表实现、新增曲目/歌词/响度缓存与 CDN 节点调度、增加微信会话自动续期与大歌单并发分页、补齐歌单广场/已购音乐/个人主页/热搜/风格电台/评论点赞/收藏歌单/听歌上报与高清封面适配，并将「我喜欢的音乐」整合至「我的歌单」置顶。

### 第三方组件许可

打包产物 `dist/` 与 Release `.zip` 内均随附以下第三方组件完整许可证：

- `qrc-des.LICENSE` — BSD-3-Clause（The Go Authors）
- `pako.LICENSE` — MIT
- `jsqr.LICENSE` — Apache-2.0
- `jpeg-js.LICENSE` — BSD-3-Clause

### 免责声明

- 本项目仅供个人学习与技术交流使用，不隶属于腾讯或 QQ 音乐，也不绕过任何版权、地区或会员权限限制；歌曲能否完整播放取决于 QQ 音乐服务端及账号自身权益。
- 登录凭据以明文保存在本机 MyGo Music 插件数据目录中，并非系统密钥链；退出登录会删除本地凭据，但不会撤销 QQ 服务器上的登录会话。

## 开发与打包

```bash
npm ci
npm test        # 执行单元测试
npm run build   # 重新生成 dist/ 目录
npm run pack    # 生成可直接上传 GitHub Release 的 .zip 安装包
```
