# Boss 潜客线索采集（浏览器扩展）

在 Boss 直聘页面正常浏览时，自动记录公司与在招岗位数量，导出 Excel / CSV / JSON 供自己分析。
扩展不上传数据、不登录第三方账号、不额外调用接口，所有结果只保存在本机浏览器。

## 功能

- **旁路采集**：只读取页面本来就会发出的接口响应，并补充解析页面 DOM，不额外发起站外请求。
- **岗位口径**：岗位总数只取公司详情页「在招职位 N 个」，「在招 BOSS」单独记为招聘者人数，不用列表卡片数量估算。
- **公司名口径**：只认公司详情页顶部标题与接口公司字段；网页标题、产品介绍、JD 正文、图片 alt / logo 文件名一律不作为公司名来源，取不到就留空标「待核实」。
- **去重**：按公司ID（encryptBrandId / 公司页链接里的 ID）去重，同名不同 ID 不会被合并。
- **导出**：Excel / CSV / JSON 三种格式，可导出诊断数据排查识别问题。
- **跨天查重**：导入历史导出的 Excel / CSV，标记「已存在」，导出时默认只导新公司。
- **批量抓取**：自动打开公司详情页采集，每个页面随机停留 3–30 秒，支持每日上限、风控冷却、断点续跑，最多双标签并行。
- **岗位/行业词典**：内置岗位与行业词典，按「电脑使用强度 + 招聘扩张」给出需求分，可自行修改 JSON 词典。

## 安装

需要 Chrome 111 及以上，或同内核版本的 Edge。全程点鼠标，不需要开发者工具或命令行。

1. 在本仓库页面点右上角 **Code → Download ZIP**，解压到固定目录；
2. 打开 `chrome://extensions`（Edge 为 `edge://extensions`），开启「开发者模式」；
3. 点「加载已解压的扩展程序」，选择含 `manifest.json` 的那一层目录。

详细步骤与常见问题见 [安装说明.txt](安装说明.txt)。

## 权限与隐私

| 项目 | 说明 |
| --- | --- |
| `storage` / `unlimitedStorage` | 在本机保存采集结果与历史公司库 |
| `host_permissions: *://*.zhipin.com/*` | 读取页面数据 |

- 不读取账号密码，不发送任何数据到外部服务器。
- 卸载扩展不会删除已经导出的 Excel / CSV / JSON 文件。

## 目录结构

```
manifest.json            扩展清单（MV3）
background.js            Service Worker：汇总、去重、落盘、徽标
inject.js                主世界脚本：旁路拦截页面 fetch / XHR 响应
bridge.js                隔离世界脚本：接口数据 + DOM 解析，转交后台
panel.html / panel.css   采集面板
panel.js                 面板逻辑：列表、筛选、导出、批量调度
batch.js                 批量队列状态机（纯函数，可 Node 自检）
pace.js                  人工节奏：随机停留、每日配额、冷却、断点
scoring.js               需求分计算（岗位结构 + 招聘扩张 + 行业微调）
known.js                 历史公司库：归一化与跨天查重
xlsx-writer.js           极简 XLSX 写出（ZIP 存储 + inlineStr）
xlsx-reader.js           极简 XLSX / CSV 读取
job-dictionary.json      岗位词典与电脑使用强度
industry-dictionary.json 行业词典与强需度
icons/                   扩展图标
```

## 自定义

- 评分权重与硬性排除阈值在 `scoring.js` 的 `DEFAULT_CONFIG`。
- 岗位、行业分档在 `job-dictionary.json`、`industry-dictionary.json`，改完重新加载扩展即可生效。

## 免责声明

本项目仅供个人学习与研究使用。请遵守目标网站的服务条款与 robots 协议，自行控制采集频率与范围，不要用于商业爬取或大规模抓取。使用产生的任何后果由使用者自行承担。

## License

[MIT](LICENSE)
