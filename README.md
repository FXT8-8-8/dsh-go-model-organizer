# 模型管理（dsh-go 插件）

给 dsh-go 手机 App 用的本地插件：把当前主机的模型按渠道和分类整理出来，方便切换、体检和清理；渠道额度耗尽时自动换渠道，报错还能一键翻成中文。

> 0.3.0 起，原「渠道自动切换」（local-channel-failover）已并入本插件，作为模型管理面板「渠道」区里的**渠道切换**二级界面。旧插件不再单独安装。

## 功能

- **模型管理**：按「对话 / 多模态 / 生成 / 专用 / 智能体」五类分组，渠道顺序与引擎一致，不做二次排序
- **渠道筛选**：进入面板自动定位到当前模型所在渠道，面板内点选不被覆盖
- **一键切换**：点模型即切换到当前对话；新对话没有会话时改设默认模型
- **通断测试**：绿点=能连上且正常返回、黄点=没有返回结果（空流/超时/中止）、红点=返回了错误（连不上/认证失败/余额不足/限流）；会检查返回文本，网关把「余额不足」当正常回复流出也能识别成红点；已被「渠道自动切换」摘除的渠道（余额不足/额度用完/密钥失效）直接判红、跳过请求，不被转移到别的渠道误判成绿；再点取消；限流自动退避重试
- **批量清理**：模型编辑模式支持多选、全选、批量删除（带确认）
- **报错翻译**：抓当前对话最新的报错并翻成中文，可切回原文；只翻当前对话，无报错时提示「无报错内容可供翻译」
- **渠道切换**（原独立插件，现为渠道区里的二级界面）：额度耗尽、余额不足、密钥失效、限流时，在同一条消息里自动换到可用渠道，你不用重发。点渠道区「渠道切换」看每个渠道的实时状态、失败详情与切换历史，可单渠道恢复或全部恢复
- **自动回池**：每日额度类次日 0 点自动探测；限流/网络类 30 秒短冷却；余额/key 类到期自动重试，也可手动恢复
- **实时刷新**：在 dsh-go 的「设置 › 模型」里增删渠道、增删模型，回到本面板即刻对齐；面板重开时也会先对比配置再渲染，不用手点

翻译走微软 Edge 翻译通道，不需要 key、不消耗模型额度。

## 配置（可选）

渠道切换的三份本机配置放在插件的 `data/` 目录，**不随仓库分发**（里面是你的渠道 ID）。仓库的 `examples/` 里有空模板，复制过去改即可：

```sh
cd ~/.dsh/dsh-go/plugins/local-model-organizer
mkdir -p data
cp examples/chain.json examples/channels.json examples/routing.json data/
```

| 文件 | 作用 | 不存在时 |
|---|---|---|
| `data/chain.json` | 首选切换链，按顺序排的 `{provider, model}` 列表 | 用空链（不指定首选，全部候选一起竞速） |
| `data/channels.json` | 渠道覆盖：`{"<渠道ID>": {"pool": true, "quotaPolicy": "daily"}}` | 用内置默认规则 |
| `data/routing.json` | `{"sameFamily": false}` 决定是否优先同厂模型 | 默认不同厂 |

改完立即生效，不用重启引擎（按文件 mtime 自动重读）。

## 安装

插件市场：在插件页启用「自定义插件索引」，添加索引地址后安装。

手动安装：

```sh
dsh plugin --profile web add dsh-go-model-organizer
```

装完**重启引擎并按最近任务划掉 App 再打开**，胶囊才会出现。

## 说明

- 只读引擎的模型注册表，不改 App 自带的「设置 › 模型」页面（「同步模型」例外：它按面板集合写回配置）
- 删除模型、改默认模型都直接写引擎配置，删错了要去设置里加回来
- 「同步模型」会按面板集合增删配置里的模型；写前自动快照到 `~/.dsh/dsh-go/backups/model-sync-*.json`（留最近 10 份），点「撤销同步」一键补回
- 通断测试会真实调用接口，整批测试会消耗少量额度
- 渠道增删自动跟新靠两条判据同时盯着：配置里的「渠道 + 各渠道模型 id 列表」签名，和引擎注册表里的渠道集合。任一变化立即整表重读；都没变时每 15 秒兜底重读一次（渠道改名、模型属性变化这类签名抓不到的变化靠它）。两条都读不到的间隙沿用上一次结果，不会把面板刷成空白；面板不含手动刷新按钮，重开面板即按最新配置渲染
- 摘除/恢复会广播模型目录变更，App 的「选择模型」弹窗随之刷新，不用重启引擎
- 日志：运行日志与排障探针统一写到 `logs/failover-<日期>.log`，按天分文件、单文件超 2MB 滚动、保留 7 天后自动清理。想关掉探针写日志，用 `DSH_MO_PROBE=0` 重启引擎

## 卸载旧插件

0.3.0 之前若单独装过「渠道自动切换」，需要停用它，否则两套切换内核会同时拦截模型请求、各维护一份摘除状态：

```sh
dsh plugin --profile web remove local-channel-failover
python3 - <<'PY'
# 或者只改 profile 的 bundles 列表（等价写法）
p = os.path.expanduser('~/.dsh/profiles/web/package.json')
d = json.load(open(p))
b = d['dsh']['profile']['bundles']
if 'local-channel-failover' in b:
    b.remove('local-channel-failover')
    json.dump(d, open(p, 'w'), ensure_ascii=False, indent=1)
    print('已停用 local-channel-failover')
PY
```

## 误删了怎么恢复

三层保险，从快到彻底：

1. **面板里点「撤销同步」**：读最近一份写前快照，只把丢掉的模型按原位置补回，不删任何东西。
2. **命令行预演再写盘**（仓库自带脚本）：
   ```sh
   cd ~/.dsh/dsh-go/plugins/local-model-organizer
   python3 tools/restore-models.py --list                       # 所有可用快照
   python3 tools/restore-models.py --diff  <快照>                # 看丢了哪些模型
   python3 tools/restore-models.py --restore <快照>              # 预演
   python3 tools/restore-models.py --restore <快照> --apply      # 真写盘
   ```
   指定单个渠道加 `--provider custom-xxx`；写盘前会自动把当前配置再备份一份 `cordis.patch.yml.bak-<时间>`。
3. **整份配置回滚**：`cp ~/.dsh/profiles/web/cordis.patch.yml.bak-<时间> ~/.dsh/profiles/web/cordis.patch.yml`，退回那次同步之前的状态（会连带回退那之后的所有配置改动）。

恢复后重启引擎，App 里的模型列表才刷新。

## 上架官方市场

市场只认 npm 上的精确版本，仓库本身只存一个 JSON 条目，不托管代码。

### 1. 发 npm

```sh
npm publish --registry=https://registry.npmjs.org/ --access public
```

- 本机默认 registry 是 npmmirror，**必须显式带 `--registry`**，否则发不出去
- token 要有「Read and write + All packages」；classic 的 **Automation** 类型最省事（自带 bypass 2FA）
- 报 `Two-factor authentication or granular access token with bypass 2fa enabled is required` 就是 token 缺包权限或没勾 bypass，换 token，不要重试

### 2. 提 PR

在官方市场仓库的 `plugins/` 加一个 JSON：普通包 `<包名>.json`，`@scope/name` 写 `@scope__name.json`。一次 PR 只加或改一个条目，升级就改同一个文件的 `version`。

```json
{
  "name": "dsh-go-model-organizer",
  "version": "0.1.0",
  "title": { "zh": "模型管理", "en": "Model organizer" },
  "summary": { "zh": "…", "en": "…" },
  "category": "tools",
  "screenshots": [],
  "homepage": "https://github.com/FXT8-8-8/dsh-go-model-organizer"
}
```

`en` 必填；分类只能 `tools` `media` `productivity` `communication` `other`；不要写 `tier`、risk、integrity。

### 3. auto-merge 那个坑（重要）

`market/catalog` 会正常通过，但 `auto-merge` 作业必然失败：

```
GraphqlResponseError: Pull request is in unstable status
```

原因是它在自己那条检查还在 `in_progress` 时就去调 `enablePullRequestAutoMerge`，GitHub 判定 PR 状态不稳定，直接拒绝。而且失败的那条 `auto-merge` 检查本身又让 PR 一直停在 `unstable`，形成死循环。

实测无效的补救：重开 PR、推空提交换 head、等 CodeRabbit 跑完再触发——都会再失败一次，只是多几条红叉。仓库里唯一合并成功的 #60 也是同样报错、由维护者手动合的。

**结论**：`market/catalog` 绿了就别再折腾，去 PR 下留言请维护者手动 Squash and merge。合并后 `publish.yml` 每十分钟构建一次，App 插件页才搜得到。

### 4. 权限提醒

市场仓库属于维护者本人。你的 token 若没有该仓库的写权限，看不到合并按钮是正常的，不是操作错了。

## 许可

MIT

## 发布与更新

安装源是本仓库里的 `market-index.json`，市场按索引里的 `source.commit` 拉取固定提交，所以**仓库必须是 Public**。

更新一个版本：

```sh
# 1. 改代码后提交
git add -A && git commit -m "说明改了什么"

# 2. 取出新提交并写进索引
SHA=$(git rev-parse HEAD)
python3 - "$SHA" <<'PY'
import json,sys
p='market-index.json'
d=json.load(open(p))
d['plugins'][0]['versions'][0]['source']['commit'] = sys.argv[1]
json.dump(d,open(p,'w'),ensure_ascii=False,indent=2); open(p,'a').write('\n')
PY
git add -A && git commit -m "锁定提交 $SHA"

# 3. 推送
git push
```

索引地址两种写法，按需要选：

| 地址 | 特点 |
|---|---|
| `https://raw.githubusercontent.com/USER/REPO/main/market-index.json` | 立即生效，适合自用 |
| `https://cdn.jsdelivr.net/gh/USER/REPO@main/market-index.json` | 有 CDN 缓存，更新可能滞后，速度快 |

要立刻让已添加索引的人拿到新版，用 raw 地址，或把索引地址换成 `@<commit>` 固定版本。

推送凭据目前明文写在 `.git/config` 的 remote 里（Personal Access Token，需 `repo` 权限）。token 过期后要重新生成并：

```sh
git remote set-url origin https://USER:新TOKEN@github.com/USER/REPO.git
```

版本号变更时同步改 `package.json` 与索引里的 `version`。
