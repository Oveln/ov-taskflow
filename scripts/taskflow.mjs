#!/usr/bin/env node
/** Local Taskflow CLI. The Host, CLI and UI share the same checked domain. */
import { Taskflow } from '../lib/taskflow.js'
import { runCheck } from '../lib/checks.js'
import { git } from '../lib/git.js'

const args = process.argv.slice(2)
const positional = [], flags = {}
for (let i = 0; i < args.length; i++) {
  if (args[i].startsWith('--')) flags[args[i].slice(2)] = args[i + 1] && !args[i + 1].startsWith('--') ? args[++i] : true
  else positional.push(args[i])
}
const [command, sub, id] = positional
const out = value => process.stdout.write(JSON.stringify(value, null, 2) + '\n')
const parse = value => value ? JSON.parse(value) : {}
try {
  if (!command || command === 'help' || flags.help) {
    process.stdout.write(`Taskflow — 本地任务与 PR\n\n  init [--backend local]\n  task add --title TEXT [--input JSON]\n  task list | task get ID\n  publish ID --input JSON\n  feedback ID --input JSON\n  review ID --input JSON\n  finding ID --input JSON\n  check ID --input JSON   argv 实际执行，退出码由执行器产生，不可直接上报\n  query [ID]\n  diff ID --revision N --path PATH\n  pause ID | resume ID\n  doctor\n\n业务状态由审核、问题和检查推导；task set 不允许直接改状态或伪造批准。\n检查通过必须来自真实执行；CLI 不接收捏造的检查结果或用户授权。\n用户只与主 Session 沟通，Issues/PR 页面用于查看。\n`)
  } else {
    const flow = new Taskflow(flags.repo || process.cwd())
    flow.store.assertLegacyWriter()
    switch (command) {
      case 'init':
        if (flags.backend && flags.backend !== 'local') throw new Error('当前版本只支持本地 local 后端，无需远端仓库')
        flow.store.update(() => {}); out({ ok: true, repo: flow.repo, backend: 'local' }); break
      case 'task':
        if (sub === 'add') out(flow.create({ ...parse(flags.input), title: flags.title || parse(flags.input).title, dependsOn: flags['depends-on'] ? [Number(flags['depends-on'])] : parse(flags.input).dependsOn }))
        else if (sub === 'list') out({ tasks: flow.list().filter(t => !flags.status || t.status === flags.status) })
        else if (sub === 'get') out(flow.get(id))
        else if (sub === 'set') throw new Error('task set 已禁用；请调用 publish / feedback / review 等业务操作，不能直接改状态')
        else throw new Error('未知 task 操作')
        break
      case 'publish': out(flow.publish(sub, parse(flags.input))); break
      case 'feedback': out(flow.feedback(sub, parse(flags.input))); break
      case 'review': out(flow.review(sub, parse(flags.input))); break
      case 'finding': out(flow.finding(sub, parse(flags.input))); break
      case 'check': out(await runCheck(flow, sub, parse(flags.input))); break
      case 'query': out(sub ? flow.view(sub) : { repo: flow.repo, common: flow.store.common, tasks: flow.list() }); break
      case 'diff': out(flow.diff(sub, Number(flags.revision), flags.path)); break
      case 'pause': case 'resume': out(flow.pause(sub, command === 'pause')); break
      case 'merge': throw new Error('请在主 Session 明确授权当前交付版本，或自行在 Git 中合并；CLI 不接收伪造的用户批准')
      case 'claim': throw new Error('角色绑定由 Host 派发时自动记录真实 Session ID，不能手工 claim 名称')
      case 'verify': throw new Error('请使用主 Session 的 run_check 操作在固定提交上运行检查')
      case 'journal': out(flow.store.update(data => { data.journal.push({ at: new Date().toISOString(), note: positional.slice(1).join(' ') }); return { ok: true } })); break
      case 'doctor': out({ ok: true, repo: flow.repo, common: flow.store.common, tasks: flow.list().length, git: git(flow.repo, ['--version']).trim() }); break
      default: throw new Error(`未知命令: ${command}`)
    }
  }
} catch (error) { process.stderr.write(String(error.message || error) + '\n'); process.exitCode = 1 }
