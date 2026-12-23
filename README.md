# TG-Guard 群组管理机器人（Cloudflare Workers + D1）

## 功能
| 功能 | 说明 |
|---|---|
| 入群验证 | 新成员进群后先禁言，在群里点按钮答算术题，答对后解除禁言；答错或超时会被踢出，5 分钟后可以重新加入。管理员可以在验证消息上直接点「放行」或「踢出」 |
| 审批验证 | 群开启「审批新成员」后，申请者在 bot 私聊里答题，答对自动批准 |
| 全局封禁 | `/ban` 会在所有已启用的群里同时封禁，并删除他的消息；`/unban` 全部解除 |
| 黑名单拦截 | 黑名单或骗子库里的人一进群、一发言就会被自动封禁 |
| 内容过滤 | 违禁词、链接自动删除（管理员不受影响） |
| 防刷屏 | 10 秒内发超过 N 条消息，自动禁言 10 分钟 |
| 群清洁 | 删除进群/退群提示；bot 发的提示消息过一段时间自动删除 |
| 防滥用 | 只有 ADMIN_UID 本人拉 bot 进群才会生效，别人拉进去 bot 会自动退出；非管理员拉进来的机器人会被移除 |
| 统计 | `/stats` 查看今日统计，`/banlist` 查看封禁列表，`/groups` 查看已启用的群 |

## 部署
1. 找 @BotFather 新建一个 bot（**不要和私聊 bot 共用**），拿到 Token
2. CF → D1 → Create，名称 `tg-guard`
3. Workers → Create → 粘贴 `src/worker.js` → Deploy
4. Settings：
   - Bindings → D1，变量名 **`DB`**
   - Variables：`BOT_TOKEN`、`BOT_SECRET`（Secret 类型），`ADMIN_UID`（Text 类型），其他变量按需填写
   - **Triggers → Cron Triggers → 添加 `* * * * *`（每分钟）**。不加这一步，超时踢人和自动删消息都不会执行
5. 浏览器访问 `https://<worker>.workers.dev/registerWebhook?secret=<BOT_SECRET>`
6. 用**主号**私聊 bot 发 `/start`（不然收不到日志通知）
7. 用主号把 bot 拉进群，设为管理员，开启权限：**删除消息、封禁用户、邀请用户**

用 Wrangler 部署：`npx wrangler d1 create tg-guard`，把 database_id 填进 wrangler.toml，然后执行 `secret put` 设置两个机密，最后 `npm run deploy`。Cron 已经写在 wrangler.toml 里了。

## 变量
| 变量 | 默认 | 说明 |
|---|---|---|
| `BOT_TOKEN` | — | Secret |
| `BOT_SECRET` | — | Secret |
| `ADMIN_UID` | — | 你的 UID |
| `VERIFY_TIMEOUT` | 180 | 验证超时，单位秒 |
| `BLOCK_WORDS` | 空 | 违禁词，用逗号分隔 |
| `FILTER_LINKS` | 1 | 过滤链接，填 0 关闭 |
| `FLOOD_LIMIT` | 5 | 10 秒内最多几条消息，填 0 关闭 |
| `DELETE_SERVICE_MSG` | 1 | 删除进群/退群提示 |
| `WELCOME_MSG` | 空 | 验证通过后的欢迎语，`{name}` 会替换成对方名字，2 分钟后自动删除 |
| `FRAUD_DB_URL` | 空 | 骗子 UID 列表 |

## 命令
**群内**（管理员使用，回复目标用户的消息）：`/ban [理由]` `/unban [ID]` `/kick` `/mute [分钟]` `/unmute` `/stats` `/help`；`/reg` 用于手动启用已经在群里的 bot

**私聊**（只有 ADMIN_UID 能用）：`/ban ID [理由]` `/unban ID` `/banlist` `/groups` `/stats`
把任意用户的消息**转发给 bot**，就能看到他的 UID，还可以一键全局封禁

## 测试清单
- [ ] bot 进群并设为管理员后，主号收到「✅ 已启用管理」
- [ ] 小号进群后被禁言，出现验证题；答对后能发言
- [ ] 小号答错，被踢出
- [ ] 不答题，约 3～4 分钟后被踢出（要配置 Cron）
- [ ] 小号发链接，消息被删除
- [ ] 回复小号消息发 `/ban`，小号被封禁；私聊 bot 发 `/unban ID` 解除
- [ ] 群开启审批后，小号申请加入，在私聊里答题后自动通过

## 注意
- 群必须是**超级群**才能禁言新成员。公开群、或者设置过管理员权限的群，一般已经自动升级成超级群了
- 普通群升级成超级群后群 ID 会变，bot 会自动更新
- 防刷屏的计数存在 Worker 内存里，属于近似统计，用来挡刷屏足够了
- 超时踢人靠 Cron 每分钟检查一次，实际踢出时间会比设定的超时晚最多 1 分钟
