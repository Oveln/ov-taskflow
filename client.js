window.__ModuleLoader__.load({
  id: 'ov-taskflow',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    /** Settings namespace = the Host row id, which is what `configForms.get()` addresses. */
    const NS = 'taskflow-roles'
    /** Locale dictionary namespace + the main-panel key the sidebar navigation addresses. */
    const LOCALE_NS = 'taskflow'
    const PANEL_ID = 'taskflow'

    /** Role keys in display order, keyed into the dictionaries. */
    const ROLES = [
      { key: 'design', labelKey: 'roleDesign', hintKey: 'roleDesignHint' },
      { key: 'implement', labelKey: 'roleImplement', hintKey: 'roleImplementHint' },
    ]

    // User-visible copy lives in one dictionary per locale; `ctx.locale.bind` reads the ACTIVE
    // locale at call time and falls back through the registered chain to English, so a locale
    // switch re-renders these strings without any remount (installed dsh-client-locale contract).
    const zh = {
      settingsRolesLabel: 'Taskflow 角色',
      settingsIntro: '配置设计、实施和审核模型路线及压缩阈值。审核名单只影响之后的新审核轮；现有任务继续使用发布时保存的审核快照。',
      roleDesign: '设计', roleDesignHint: '读代码、出设计文档',
      roleImplement: '实施', roleImplementHint: '在任务 worktree 里写代码',
      providerLabel: 'Provider', modelLabel: 'Model', effortLabel: '推理强度', thresholdLabel: '自动压缩阈值',
      unsetOption: '（未设置）', effortNoneOption: '（该模型无此项）', effortDefaultOption: '（模型默认）',
      reviewersTitle: '动态审核者', addReviewer: '添加审核者',
      reviewersHint: '每轮审核名单在发布时固定。修改全局名单不会改变进行中的审核。',
      reviewerIdLabel: '稳定 ID', reviewerNameLabel: '名称', reviewerFocusLabel: '审核侧重', enabledLabel: '启用',
      removeReviewer: '移除审核者', saveReviewers: '保存审核名单', reviewerDefaultName: '审核者',
      errReviewerCount: '审核者总数必须为 1–8 位',
      errReviewerId: '审核者 id 必须为 1–32 位小写字母、数字或连字符，且以字母开头',
      errReviewerDuplicate: '审核者 id 不能重复',
      errReviewerEnabled: '启用的审核者必须为 1–8 位',
      errReviewerName: '审核者名称最多 120 个字符',
      errReviewerFocus: '审核侧重最多 200 个字符',
      errReviewerThreshold: '自动压缩阈值必须介于 20% 和 95%',
      savedReviewers: '已保存；只影响之后的新审核轮，进行中的审核保留快照',
      savedLead: '已保存；对之后新建的主 Session 生效',
      savedRole: '已保存；对下一次角色派发生效',
      saveConflict: '保存失败：配置已被其他窗口改动，请重试',
      saveFailedPrefix: '保存失败：',
      loadingCatalog: '正在读取模型目录…',
      errConfigForms: '宿主未提供 configForms 服务',
      errNamespacePrefix: '设置命名空间', errNamespaceSuffix: '未被宿主提供',
      unavailableNamespace: '设置命名空间 "taskflow-roles" 未被宿主提供',
      unavailableHint: '确认插件配置行（cordis.patch.yml 的 taskflow-roles 行）已启用',
      leadSectionTitle: '主 Session',
      leadTiming: '仅对之后新建的主 Session 生效；现有 Session 保留原阈值。',
      catalogUnavailable: '模型目录不可用，只能显示已保存的值。',
      panelLabel: 'Taskflow',
      projectLabel: '项目', issuesTab: 'Issues', prsTab: 'PRs',
      searchPlaceholder: '搜索任务', allStatuses: '所有状态', refresh: '刷新',
      loadingTasks: '正在读取本地任务…', noWorkspaces: '没有可用的 DSH 工作区',
      noMatchingTasks: '没有符合条件的任务', errWorkspaces: 'Host 未提供工作区目录',
      noPr: '无 PR', prVersionsSuffix: '版',
      backToList: '返回列表',
      tabOverview: '概览', tabTimeline: '活动', tabChanges: '变更',
      loadingDetail: '正在读取任务详情…', noDescription: '没有描述',
      statusPrefix: '状态：', acceptanceTitle: '验收标准', unsetText: '未设置',
      reviewChecksTitle: '审核与检查', pendingReview: '待审核', checkPassed: '通过', checkFailed: '失败',
      noActivity: '暂无活动', prRevisionLabel: 'PR 版本', fromPathPrefix: '来自 ',
      artifactsTitle: '本地验收产物', loadingDiff: '正在读取固定版本 diff…',
      pickFile: '选择变更文件', pickFilePrompt: '选择文件后显示 diff',
      noRevisions: '此 Issue 尚无 PR 版本',
      errNoConnection: '宿主未提供页面 RPC 通道（connection.rpc），无法读取 Taskflow',
      errRpcTimeout: 'Taskflow 请求超时，宿主未在限定时间内响应',
      errQueryRejected: 'Taskflow 查询请求被拒绝', errQueryFailed: 'Taskflow 查询失败',
      prepareUnavailable: '该项目的 Taskflow 主会话暂不可用，直至恢复成功；刷新或工作区变化后会自动重试',
      errPrepareRejected: 'Taskflow 恢复请求被拒绝', errPrepareFailed: 'Taskflow 恢复失败',
      errOpenService: '宿主未提供本机打开服务', errOpenFailed: '无法打开本地产物',
      activityLabel: 'activity',
      statusImplement: '实施中', statusReview: '待审核', statusChanges: '待修复', statusChecks: '待检查',
      statusReady: '待合入', statusPaused: '已暂停', statusDone: '已合入', statusClosed: '已关闭', statusLegacy: '旧版待迁移',
      allStatusesChip: '全部',
      timeJustNow: '刚刚', timeMinuteUnit: ' 分钟前', timeHourUnit: ' 小时前', timeDayUnit: ' 天前',
      branchLabel: '分支', worktreeLabel: '工作树', updatedPrefix: '更新于 ',
      taskInfoTitle: '任务信息', dependenciesLabel: '依赖', requiredChecksTitle: '必需检查',
      emptyBoardTitle: '这个项目还没有 Taskflow 任务',
      emptyBoardHint: '在主会话里直接说需求，或运行 node scripts/taskflow.mjs task add --title "…"',
      noAcceptance: '未设置验收标准', checkPending: '未运行',
      reviewApprove: '通过', reviewChanges: '要求修改',
      diagLabel: '注册状态', openBoard: '打开看板',
      diagnosticsLabel: '诊断', resultKeysLabel: '返回字段',
    }
    const en = {
      settingsRolesLabel: 'Taskflow roles',
      settingsIntro: 'Configure the design, implementation and reviewer model routes and compression thresholds. The reviewer list only affects future review rounds; running tasks keep the snapshot frozen at publish time.',
      roleDesign: 'Design', roleDesignHint: 'Reads code and writes the design document',
      roleImplement: 'Implement', roleImplementHint: 'Writes code in the task worktree',
      providerLabel: 'Provider', modelLabel: 'Model', effortLabel: 'Reasoning effort', thresholdLabel: 'Auto-compaction threshold',
      unsetOption: '(unset)', effortNoneOption: '(model has none)', effortDefaultOption: '(model default)',
      reviewersTitle: 'Reviewers', addReviewer: 'Add reviewer',
      reviewersHint: 'Each round\'s roster is frozen at publish. Editing the global list never changes a running review.',
      reviewerIdLabel: 'Stable ID', reviewerNameLabel: 'Name', reviewerFocusLabel: 'Focus', enabledLabel: 'Enabled',
      removeReviewer: 'Remove reviewer', saveReviewers: 'Save reviewer list', reviewerDefaultName: 'Reviewer',
      errReviewerCount: 'The reviewer list must hold 1–8 reviewers',
      errReviewerId: 'Reviewer ids must be 1–32 lowercase letters, digits or hyphens, starting with a letter',
      errReviewerDuplicate: 'Reviewer ids must be unique',
      errReviewerEnabled: 'Between 1 and 8 reviewers must stay enabled',
      errReviewerName: 'Reviewer names allow at most 120 characters',
      errReviewerFocus: 'Reviewer focus allows at most 200 characters',
      errReviewerThreshold: 'The compression threshold must be between 20% and 95%',
      savedReviewers: 'Saved; only future review rounds change, running reviews keep their snapshot',
      savedLead: 'Saved; applies to main sessions created later',
      savedRole: 'Saved; applies to the next dispatch of this role',
      saveConflict: 'Save failed: the configuration changed in another window; retry',
      saveFailedPrefix: 'Save failed: ',
      loadingCatalog: 'Reading the model catalog…',
      errConfigForms: 'The Host does not provide the configForms service',
      errNamespacePrefix: 'The settings namespace', errNamespaceSuffix: 'is not served by the Host',
      unavailableNamespace: 'The settings namespace "taskflow-roles" is not served by the Host',
      unavailableHint: 'Check that the plugin\'s configuration row (the taskflow-roles row in cordis.patch.yml) is enabled',
      leadSectionTitle: 'Main session',
      leadTiming: 'Only main sessions created later pick this up; existing sessions keep their threshold.',
      catalogUnavailable: 'The model catalog is unavailable; only saved values are shown.',
      panelLabel: 'Taskflow',
      projectLabel: 'Project', issuesTab: 'Issues', prsTab: 'PRs',
      searchPlaceholder: 'Search tasks', allStatuses: 'All statuses', refresh: 'Refresh',
      loadingTasks: 'Reading local tasks…', noWorkspaces: 'No DSH workspace is available',
      noMatchingTasks: 'No tasks match the filters', errWorkspaces: 'The Host does not provide the workspace directory',
      noPr: 'no PR', prVersionsSuffix: 'versions',
      backToList: 'Back to list',
      tabOverview: 'Overview', tabTimeline: 'Activity', tabChanges: 'Changes',
      loadingDetail: 'Reading task details…', noDescription: 'No description',
      statusPrefix: 'Status: ', acceptanceTitle: 'Acceptance criteria', unsetText: 'Not set',
      reviewChecksTitle: 'Reviews and checks', pendingReview: 'pending', checkPassed: 'passed', checkFailed: 'failed',
      noActivity: 'No activity yet', prRevisionLabel: 'PR revision', fromPathPrefix: 'from ',
      artifactsTitle: 'Local acceptance artifacts', loadingDiff: 'Reading the pinned revision diff…',
      pickFile: 'Pick a changed file', pickFilePrompt: 'Select a file to show its diff',
      noRevisions: 'This issue has no PR revision yet',
      errNoConnection: 'The Host does not provide the page RPC carrier (connection.rpc)',
      errRpcTimeout: 'The Taskflow request timed out; the Host did not answer in time',
      errQueryRejected: 'The Taskflow query request was refused', errQueryFailed: 'The Taskflow query failed',
      prepareUnavailable: 'The Taskflow main session for this project stays unavailable until preparation succeeds; it retries on refresh or workspace changes',
      errPrepareRejected: 'The Taskflow prepare request was refused', errPrepareFailed: 'The Taskflow prepare failed',
      errOpenService: 'The Host does not provide a local-open service', errOpenFailed: 'The local artifact could not be opened',
      activityLabel: 'activity',
      statusImplement: 'Implementing', statusReview: 'In review', statusChanges: 'Changes requested', statusChecks: 'Checks running',
      statusReady: 'Ready to merge', statusPaused: 'Paused', statusDone: 'Merged', statusClosed: 'Closed', statusLegacy: 'Legacy',
      allStatusesChip: 'All',
      timeJustNow: 'just now', timeMinuteUnit: ' min ago', timeHourUnit: ' h ago', timeDayUnit: ' d ago',
      branchLabel: 'Branch', worktreeLabel: 'Worktree', updatedPrefix: 'updated ',
      taskInfoTitle: 'Task info', dependenciesLabel: 'Depends on', requiredChecksTitle: 'Required checks',
      emptyBoardTitle: 'No Taskflow task in this project yet',
      emptyBoardHint: 'Describe the request in the lead session, or run node scripts/taskflow.mjs task add --title "…"',
      noAcceptance: 'No acceptance criteria', checkPending: 'not run',
      reviewApprove: 'approved', reviewChanges: 'changes requested',
      diagLabel: 'Slot registration', openBoard: 'Open board',
      diagnosticsLabel: 'diagnostics', resultKeysLabel: 'result keys',
    }

    const styles = {
      page: { display: 'flex', flexDirection: 'column', gap: '20px', padding: '4px 2px' },
      intro: { color: 'var(--dsw-alias-label-secondary)', fontSize: '13px', lineHeight: '1.6', margin: 0 },
      card: {
        border: '1px solid var(--dsw-alias-border-l1)',
        borderRadius: '6px',
        background: 'var(--dsw-alias-bg-layer-1)',
        padding: '14px 16px',
        display: 'flex',
        flexDirection: 'column',
        gap: '10px',
      },
      cardHead: { display: 'flex', alignItems: 'baseline', gap: '8px' },
      roleName: { color: 'var(--dsw-alias-label-primary)', fontSize: '14px', fontWeight: 600 },
      roleHint: { color: 'var(--dsw-alias-label-secondary)', fontSize: '12px' },
      grid: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: '10px' },
      field: { display: 'flex', flexDirection: 'column', gap: '4px', minWidth: 0 },
      fieldLabel: { color: 'var(--dsw-alias-label-secondary)', fontSize: '12px' },
      select: {
        width: '100%',
        boxSizing: 'border-box',
        padding: '6px 8px',
        borderRadius: '6px',
        border: '1px solid var(--dsw-alias-border-l2)',
        background: 'var(--dsw-alias-bg-base)',
        color: 'var(--dsw-alias-label-primary)',
        fontSize: '13px',
      },
      status: { fontSize: '12px', color: 'var(--dsw-alias-label-secondary)' },
      error: { fontSize: '12px', color: 'var(--dsw-alias-state-error-primary)' },
      ok: { fontSize: '12px', color: 'var(--dsw-alias-state-success-primary)' },
    }

    /**
     * Board presentation. Class-based (not inline objects) so hover, focus,
     * responsive and keyframe rules exist at all; rendered as a component-local
     * `<style>` element, which the client guidance allows because unmounting the
     * component removes it. Only `--dsw-alias-*` tokens are used, so the board
     * follows the host light/dark theme instead of freezing colors.
     */
    const TF_STYLES = `
.tf-page{display:flex;flex-direction:column;gap:16px;padding:4px 2px}
.tf-head{display:flex;align-items:flex-end;gap:12px;flex-wrap:wrap;justify-content:space-between}
.tf-project{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.tf-project-name{font-size:15px;font-weight:600}
.tf-field{display:flex;flex-direction:column;gap:4px;min-width:0}
.tf-label{color:var(--dsw-alias-label-secondary);font-size:12px}
.tf-select,.tf-input{box-sizing:border-box;padding:7px 10px;border-radius:6px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font-size:13px;min-height:32px}
.tf-select:focus-visible,.tf-input:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:1px}
.tf-btn{display:inline-flex;align-items:center;gap:6px;padding:7px 12px;border-radius:6px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font-size:13px;cursor:pointer;transition:background .12s ease}
.tf-btn:hover:not(:disabled){background:var(--dsw-alias-bg-layer-2)}
.tf-btn:disabled{opacity:.55;cursor:default}
.tf-stats{display:flex;gap:8px;flex-wrap:wrap}
.tf-chip{display:inline-flex;align-items:center;gap:6px;padding:5px 10px;border-radius:999px;border:1px solid var(--dsw-alias-border-l1);background:transparent;color:var(--dsw-alias-label-secondary);font-size:12px;cursor:pointer;transition:background .12s ease,color .12s ease}
.tf-chip:hover{background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary)}
.tf-chip[aria-pressed="true"]{border-color:var(--dsw-alias-brand-primary);background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary)}
.tf-chip-count{font-variant-numeric:tabular-nums;font-weight:600;color:var(--dsw-alias-label-primary)}
.tf-toolbar{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
.tf-grow{flex:1;min-width:180px}
.tf-tabs{display:inline-flex;gap:4px;padding:3px;border-radius:8px;background:var(--dsw-alias-bg-layer-2)}
.tf-tab{padding:6px 12px;border:0;border-radius:6px;background:transparent;color:var(--dsw-alias-label-secondary);font-size:13px;cursor:pointer}
.tf-tab[aria-selected="true"]{background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font-weight:600}
.tf-list{display:flex;flex-direction:column;border:1px solid var(--dsw-alias-border-l1);border-radius:8px;overflow:hidden;background:var(--dsw-alias-bg-layer-1)}
.tf-row{display:grid;grid-template-columns:112px minmax(0,1fr) auto auto;gap:14px;align-items:center;width:100%;padding:12px 14px;border:0;border-bottom:1px solid var(--dsw-alias-border-l1);background:transparent;color:var(--dsw-alias-label-primary);text-align:left;cursor:pointer}
.tf-row:last-child{border-bottom:0}
.tf-row:hover{background:var(--dsw-alias-bg-layer-2)}
.tf-row:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:-2px}
.tf-row-main{min-width:0;display:flex;flex-direction:column;gap:2px}
.tf-title{font-size:14px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.tf-sub{color:var(--dsw-alias-label-secondary);font-size:12px}
.tf-nowrap{white-space:nowrap}
.tf-block{display:block}
.tf-badge{display:inline-flex;align-items:center;gap:6px;padding:3px 8px;border-radius:999px;border:1px solid currentColor;background:transparent;font-size:12px;line-height:18px;white-space:nowrap}
.tf-badge .tf-dot{width:6px;height:6px;border-radius:50%;background:currentColor}
.tf-badge-ok{color:var(--dsw-alias-state-success-primary)}
.tf-badge-warn{color:var(--dsw-alias-state-warn-primary)}
.tf-badge-err{color:var(--dsw-alias-state-error-primary)}
.tf-badge-info{color:var(--dsw-alias-brand-primary)}
.tf-badge-idle{color:var(--dsw-alias-state-idle-primary)}
.tf-sections{display:flex;flex-direction:column;gap:14px}
.tf-card{display:flex;flex-direction:column;gap:10px;padding:14px 16px;border:1px solid var(--dsw-alias-border-l1);border-radius:8px;background:var(--dsw-alias-bg-layer-1)}
.tf-section-title{font-size:13px;font-weight:600;color:var(--dsw-alias-label-primary)}
.tf-rows{display:flex;flex-direction:column;gap:8px}
.tf-row-plain{display:flex;align-items:center;justify-content:space-between;gap:12px;font-size:13px;min-width:0}
.tf-row-plain>span:last-child{min-width:0;overflow:hidden;text-overflow:ellipsis}
.tf-h1{display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin:0;font-size:18px;font-weight:650}
.tf-id{color:var(--dsw-alias-label-secondary);font-weight:600;font-variant-numeric:tabular-nums}
.tf-meta{display:flex;gap:14px;flex-wrap:wrap;color:var(--dsw-alias-label-secondary);font-size:12px}
.tf-desc{margin:0;font-size:13px;line-height:1.6;color:var(--dsw-alias-label-secondary)}
.tf-checklist{display:flex;flex-direction:column;gap:6px;margin:0;padding:0;list-style:none}
.tf-checklist li{display:flex;gap:8px;font-size:13px;line-height:1.5}
.tf-check-mark{color:var(--dsw-alias-state-success-primary);flex:none}
.tf-code{padding:1px 6px;border-radius:4px;background:var(--dsw-alias-bg-layer-2);font-size:12px;overflow-wrap:anywhere}
.tf-tl{display:flex;flex-direction:column}
.tf-tl-item{display:grid;grid-template-columns:150px minmax(0,1fr);gap:14px;padding:8px 0}
.tf-tl-time{color:var(--dsw-alias-label-secondary);font-size:12px;font-variant-numeric:tabular-nums}
.tf-tl-body{position:relative;padding-left:18px;min-width:0}
.tf-tl-body:before{content:"";position:absolute;left:0;top:6px;width:8px;height:8px;border-radius:50%;background:var(--dsw-alias-brand-primary)}
.tf-tl-body:after{content:"";position:absolute;left:3px;top:18px;bottom:-16px;width:2px;background:var(--dsw-alias-border-l1)}
.tf-tl-item:last-child .tf-tl-body:after{display:none}
.tf-tl-text{font-size:13px;line-height:1.55;overflow-wrap:anywhere}
.tf-tag{display:inline-block;padding:1px 7px;border-radius:4px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-secondary);font-size:11px;line-height:18px}
.tf-split{display:grid;grid-template-columns:minmax(200px,.34fr) minmax(0,1fr);gap:16px;align-items:start}
.tf-diff-pane{min-width:0;display:flex;flex-direction:column;gap:8px}
.tf-diff-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.tf-diff{margin:0;padding:12px;border:1px solid var(--dsw-alias-border-l1);border-radius:8px;background:var(--dsw-alias-bg-base);max-height:60vh;overflow:auto;white-space:pre-wrap;overflow-wrap:anywhere;font-size:12px;line-height:1.55;color:var(--dsw-alias-label-primary);font-family:ui-monospace,SFMono-Regular,Consolas,monospace}
.tf-file{display:flex;align-items:center;justify-content:space-between;gap:10px;width:100%;padding:8px 10px;border:1px solid var(--dsw-alias-border-l1);border-radius:6px;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font-size:13px;text-align:left;cursor:pointer}
.tf-file:hover{background:var(--dsw-alias-bg-layer-2)}
.tf-file-path{min-width:0;overflow-wrap:anywhere}
.tf-empty{display:flex;flex-direction:column;align-items:center;gap:6px;padding:36px 16px;border:1px dashed var(--dsw-alias-border-l2);border-radius:8px;color:var(--dsw-alias-label-secondary);font-size:13px;text-align:center}
.tf-skeleton{height:44px;border:1px solid var(--dsw-alias-border-l1);border-radius:6px;background:var(--dsw-alias-bg-layer-1);animation:tf-pulse 1.4s ease-in-out infinite}
@keyframes tf-pulse{0%,100%{opacity:.6}50%{opacity:1}}
.tf-error{padding:10px 12px;border:1px solid currentColor;border-radius:6px;color:var(--dsw-alias-state-error-primary);font-size:13px}
.tf-warn{color:var(--dsw-alias-state-warn-primary);font-size:12px;line-height:1.6}
@media (max-width:720px){.tf-row{grid-template-columns:1fr auto}.tf-split{grid-template-columns:1fr}.tf-tl-item{grid-template-columns:96px minmax(0,1fr)}}
`

    /** Tab pill style shared by the settings page and the board (see the tabStyle scope bug note). */
    const tabStyle = active => ({ padding: '7px 10px', border: '1px solid var(--dsw-alias-border-l1)', borderRadius: '4px', color: 'var(--dsw-alias-label-primary)', background: active ? 'var(--dsw-alias-bg-layer-2)' : 'transparent', cursor: 'pointer' })

    /**
     * Which slot registrations the client half actually performed, and why one
     * failed. A slot entry whose component throws renders as an EMPTY seat with
     * no visible error, so the settings page shows this line: it is the only
     * diagnostics surface available when the board itself is unreachable.
     */
    const SLOT_STATUS = {}
    function registerSlot(name, register) {
      try {
        const dispose = register()
        SLOT_STATUS[name] = 'ok'
        return dispose
      } catch (error) {
        SLOT_STATUS[name] = 'error: ' + String(error?.message ?? error)
        return () => {}
      }
    }

    /** Bumped on every client change: the board prints it so a stale bundle is visible at a glance. */
    const BUILD_STAMP = '2026-11-27T17:52Z'
    const STATUS_TONE = { implement: 'info', review: 'info', changes_requested: 'err', checks: 'warn', ready: 'ok', paused: 'idle', done: 'ok', closed: 'idle', legacy: 'idle' }
    const STATUS_KEY = {
      implement: 'statusImplement', review: 'statusReview', changes_requested: 'statusChanges', checks: 'statusChecks',
      ready: 'statusReady', paused: 'statusPaused', done: 'statusDone', closed: 'statusClosed', legacy: 'statusLegacy',
    }
    const STATUS_ORDER = ['implement', 'review', 'changes_requested', 'checks', 'ready', 'paused', 'done', 'closed', 'legacy']

    const statusLabel = (status, t) => (STATUS_KEY[status] ? t(STATUS_KEY[status]) : String(status ?? ''))
    const statusTone = status => STATUS_TONE[status] ?? 'idle'
    const shortId = value => (typeof value === 'string' ? value.slice(0, 8) : '')

    /** Compact elapsed time without a date library; the unit copy comes from the locale. */
    function relativeTime(value, t) {
      const time = Date.parse(value ?? '')
      if (!Number.isFinite(time)) return ''
      const delta = Date.now() - time
      if (!Number.isFinite(delta) || delta < 60000) return t('timeJustNow')
      const minutes = Math.floor(delta / 60000)
      if (minutes < 60) return minutes + t('timeMinuteUnit')
      const hours = Math.floor(minutes / 60)
      if (hours < 24) return hours + t('timeHourUnit')
      return Math.floor(hours / 24) + t('timeDayUnit')
    }

    function StyleTag() {
      return h('style', { key: 'tf-styles', dangerouslySetInnerHTML: { __html: TF_STYLES } })
    }

    /**
     * Badges are element helpers, not components: they render inside list rows
     * and detail cards where a plain element keeps the tree flat (and stays
     * visible to the node-based test renderer, which only expands top-level
     * function components).
     */
    const statusBadge = (status, t) => h('span', { className: 'tf-badge tf-badge-' + statusTone(status) },
      h('span', { className: 'tf-dot', 'aria-hidden': true }),
      statusLabel(status, t))

    const verdictBadge = (verdict, t) => {
      if (!verdict) return h('span', { className: 'tf-badge tf-badge-idle' }, t('pendingReview'))
      const approved = verdict === 'APPROVE'
      const label = approved ? t('reviewApprove') : verdict === 'REQUEST_CHANGES' ? t('reviewChanges') : String(verdict)
      return h('span', { className: 'tf-badge tf-badge-' + (approved ? 'ok' : 'err') }, label)
    }

    const checkBadge = (exitCode, t) => {
      if (exitCode === 0) return h('span', { className: 'tf-badge tf-badge-ok' }, t('checkPassed'))
      if (exitCode === null || exitCode === undefined) return h('span', { className: 'tf-badge tf-badge-idle' }, t('checkPending'))
      return h('span', { className: 'tf-badge tf-badge-err' }, t('checkFailed') + ' (' + exitCode + ')')
    }

    function ThresholdField(props) {
      const { value, disabled, onCommit, t } = props
      const [draft, setDraft] = React.useState(Number(value ?? 0.8))
      React.useEffect(() => setDraft(Number(value ?? 0.8)), [value])
      const commit = () => {
        if (Number.isFinite(draft) && draft >= 0.2 && draft <= 0.95) onCommit(draft)
      }
      return h('label', { style: styles.field },
        h('span', { style: styles.fieldLabel }, t('thresholdLabel')),
        h('input', { type: 'range', min: 0.2, max: 0.95, step: 0.05, value: draft, disabled, 'aria-label': t('thresholdLabel'), onChange: event => setDraft(Number(event.target.value)), onBlur: commit }),
        h('span', { style: styles.status }, Math.round(draft * 100) + '%'),
      )
    }

    /**
     * One role row: provider / model / reasoning effort, all driven by the live
     * model catalog so the user can only pick routes that actually exist.
     */
    function RoleCard(props) {
      const { role, catalog, value, disabled, onChange, t } = props

      const groups = catalog?.groups ?? []
      const providerGroup = groups.find((group) => group.id === value.provider)
      const models = providerGroup?.models ?? []
      const modelEntry = models.find((model) => model.id === value.model)
      const efforts = modelEntry?.reasoning?.efforts ?? []

      /**
       * Switch provider and drop the two fields it invalidates.
       *
       * A model id is only meaningful inside its provider, and an effort id is
       * only meaningful inside its model. Keeping either across a switch would
       * store a route the Host cannot resolve: the select would render blank
       * (no matching option) while the saved config still held the stale id,
       * and the next dispatch would fail at `llm.resolveCallConfig`.
       */
      const changeProvider = (next) => onChange(role.key, { ...value, provider: next, model: '', reasoningEffort: '' })

      /**
       * Switch model and drop an effort the new model does not offer.
       *
       * The effort list is per model (`reasoning.efforts`), so carrying an id
       * across a model switch can leave an unsupported effort selected — the
       * exact failure `UNSUPPORTED_REASONING_EFFORT` reports at dispatch time.
       */
      const changeModel = (next) => {
        const nextEfforts = models.find((model) => model.id === next)?.reasoning?.efforts ?? []
        const keepEffort = nextEfforts.some((effort) => effort.id === value.reasoningEffort)
        onChange(role.key, { ...value, model: next, reasoningEffort: keepEffort ? value.reasoningEffort : '' })
      }

      return h('div', { style: styles.card },
        h('div', { style: styles.cardHead },
          h('span', { style: styles.roleName }, t(role.labelKey)),
          h('span', { style: styles.roleHint }, t(role.hintKey)),
        ),
        h('div', { style: styles.grid },
          h('label', { style: styles.field },
            h('span', { style: styles.fieldLabel }, t('providerLabel')),
            h('select', {
              style: styles.select,
              value: value.provider,
              disabled,
              onChange: (event) => changeProvider(event.target.value),
            },
              h('option', { value: '' }, t('unsetOption')),
              groups.map((group) => h('option', { key: group.id, value: group.id }, group.name || group.id)),
            ),
          ),
          h('label', { style: styles.field },
            h('span', { style: styles.fieldLabel }, t('modelLabel')),
            h('select', {
              style: styles.select,
              value: value.model,
              disabled: disabled || value.provider === '',
              onChange: (event) => changeModel(event.target.value),
            },
              h('option', { value: '' }, t('unsetOption')),
              models.map((model) => h('option', { key: model.id, value: model.id }, model.name || model.id)),
            ),
          ),
          h('label', { style: styles.field },
            h('span', { style: styles.fieldLabel }, t('effortLabel')),
            h('select', {
              style: styles.select,
              value: value.reasoningEffort,
              disabled: disabled || efforts.length === 0,
              onChange: (event) => onChange(role.key, { ...value, reasoningEffort: event.target.value }),
            },
              h('option', { value: '' }, efforts.length === 0 ? t('effortNoneOption') : t('effortDefaultOption')),
              efforts.map((effort) => h('option', { key: effort.id, value: effort.id }, effort.name || effort.id)),
            ),
          ),
          h(ThresholdField, { value: value.thresholdRatio, disabled, onCommit: ratio => onChange(role.key, { ...value, thresholdRatio: ratio }), t }),
        ),
      )
    }

    function reviewerDraftError(reviewers, t) {
      if (!Array.isArray(reviewers) || reviewers.length < 1 || reviewers.length > 8) return t('errReviewerCount')
      const ids = reviewers.map(reviewer => reviewer?.id)
      if (ids.some(id => typeof id !== 'string' || !/^[a-z][a-z0-9-]{0,31}$/.test(id))) return t('errReviewerId')
      if (new Set(ids).size !== ids.length) return t('errReviewerDuplicate')
      const enabled = reviewers.filter(reviewer => reviewer.enabled !== false)
      if (enabled.length < 1 || enabled.length > 8) return t('errReviewerEnabled')
      for (const reviewer of reviewers) {
        if (typeof (reviewer.name ?? '') !== 'string' || reviewer.name.length > 120) return t('errReviewerName')
        if (typeof (reviewer.focus ?? '') !== 'string' || reviewer.focus.length > 200) return t('errReviewerFocus')
        const ratio = reviewer.thresholdRatio ?? 0.8
        if (typeof ratio !== 'number' || !Number.isFinite(ratio) || ratio < 0.2 || ratio > 0.95) return t('errReviewerThreshold')
      }
      return null
    }

    /** Role routes, dynamic reviewer roster and compression timing. */
    function TaskflowRolesSection(props) {
      const { ctx, t } = props
      const [state, setState] = React.useState({ status: 'loading', error: null, catalog: null, catalogError: null, form: null })
      const [saving, setSaving] = React.useState(false)
      const [notice, setNotice] = React.useState(null)
      const [reviewerDraft, setReviewerDraft] = React.useState([])
      const [reviewerDirty, setReviewerDirty] = React.useState(false)

      React.useEffect(() => {
        let live = true
        const disposers = []

        const boot = async () => {
          // Read services through `ctx.get`, never as properties. The dynamic
          // client facade (`dynamicCordisContext` in dsh-cordis-client-runner)
          // allows `ctx.get(name)` for any service but denies an undeclared
          // property read with "service X is not declared by your plugin".
          // `get` also keeps the graceful degradation below meaningful: a
          // missing service reports itself instead of parking the whole plugin.
          const configForms = ctx?.get?.('configForms')
          const remote = ctx?.get?.('remote')

          if (!configForms || typeof configForms.get !== 'function') {
            if (live) setState({ status: 'error', error: t('errConfigForms'), catalog: null, form: null })
            return
          }

          let catalog = null
          let catalogError = null
          try {
            const response = await remote.session.modelCatalog()
            if (response?.ok) catalog = response.value
            else catalogError = response?.error?.message ?? ''
          } catch (error) {
            // A missing catalog is not fatal: the page still shows the saved
            // values, it just cannot offer a picker. Only the message is kept —
            // a stack trace in a settings row is noise, not a diagnosis.
            catalog = null
            catalogError = String(error?.message ?? error)
          }

          const form = configForms.get(NS)
          if (!form) {
            if (live) setState({ status: 'error', error: `${t('errNamespacePrefix')} "${NS}" ${t('errNamespaceSuffix')}`, catalog, form: null })
            return
          }

          const sync = () => {
            if (!live) return
            const snapshot = form.getSnapshot()
            // `configForms.get` hands out a controller for any namespace, so a
            // missing form is not the only failure: the Host serves the mirror
            // without our row and the snapshot stays 'unavailable' forever. The
            // saved values cannot render and every save would fail, so surface
            // the state instead of a blank form.
            if (snapshot.status === 'unavailable') {
              setState({ status: 'error', error: `${t('unavailableNamespace')}：${t('unavailableHint')}`, catalog, form: null })
              return
            }
            setState({ status: 'ready', error: null, catalog, catalogError, form, snapshot })
          }
          sync()
          disposers.push(form.subscribe(sync))
        }

        boot().catch((error) => {
          if (live) setState({ status: 'error', error: String(error?.message ?? error), catalog: null, form: null })
        })

        return () => {
          live = false
          for (const dispose of disposers) {
            try { dispose() } catch { /* already gone */ }
          }
        }
      }, [ctx])

      const storedReviewers = state.snapshot?.value?.reviewers
      const reviewerSignature = JSON.stringify(storedReviewers ?? [])
      React.useEffect(() => {
        if (!reviewerDirty && Array.isArray(storedReviewers)) setReviewerDraft(storedReviewers.map(reviewer => ({ ...reviewer })))
      }, [reviewerSignature, reviewerDirty])

      if (state.status === 'loading') return h('p', { style: styles.intro }, t('loadingCatalog'))
      if (state.status === 'error') return h('p', { style: styles.error }, state.error)

      const form = state.form
      const snapshot = state.snapshot
      const values = snapshot?.value ?? {}
      const writable = snapshot?.writable !== false
      const reviewerRows = reviewerDirty ? reviewerDraft : (Array.isArray(storedReviewers) ? storedReviewers : reviewerDraft)
      const changeReviewer = (index, patch) => {
        const next = reviewerRows.map((reviewer, i) => i === index ? { ...reviewer, ...patch } : reviewer)
        setReviewerDraft(next)
        setReviewerDirty(true)
      }
      const addReviewer = () => {
        if (reviewerRows.length >= 8) return
        let suffix = 1
        while (reviewerRows.some(reviewer => reviewer.id === 'reviewer-' + suffix)) suffix++
        const route = reviewerRows[0] ?? {}
        setReviewerDraft([...reviewerRows, { id: 'reviewer-' + suffix, name: `${t('reviewerDefaultName')} ${suffix}`, focus: '', enabled: true, provider: route.provider ?? '', model: '', reasoningEffort: '', thresholdRatio: 0.8 }])
        setReviewerDirty(true)
      }
      const removeReviewer = index => {
        if (reviewerRows.length <= 1) return
        setReviewerDraft(reviewerRows.filter((_, i) => i !== index))
        setReviewerDirty(true)
      }
      const saveReviewers = async () => {
        const error = reviewerDraftError(reviewerRows, t)
        if (error) { setNotice({ kind: 'error', text: error }); return }
        const ok = await onChange('reviewers', reviewerRows)
        if (ok) { setReviewerDraft(reviewerRows.map(reviewer => ({ ...reviewer }))); setReviewerDirty(false) }
      }

      const onChange = async (roleKey, next) => {
        setSaving(true)
        setNotice(null)
        try {
          const ok = await form.set(roleKey, next)
          const successText = roleKey === 'reviewers'
            ? t('savedReviewers')
            : roleKey === 'lead' ? t('savedLead') : t('savedRole')
          setNotice(ok === false
            ? { kind: 'error', text: t('saveConflict') }
            : { kind: 'ok', text: successText })
          return ok !== false
        } catch (error) {
          setNotice({ kind: 'error', text: `${t('saveFailedPrefix')}${String(error?.message ?? error)}` })
        } finally {
          setSaving(false)
        }
      }

      return h('div', { style: styles.page },
        h('p', { style: styles.intro }, t('settingsIntro')),
        ROLES.map((role) => h(RoleCard, {
          key: role.key,
          role,
          catalog: state.catalog,
          value: {
            provider: values[role.key]?.provider ?? '',
            model: values[role.key]?.model ?? '',
            reasoningEffort: values[role.key]?.reasoningEffort ?? '',
            thresholdRatio: values[role.key]?.thresholdRatio ?? 0.8,
          },
          disabled: saving || !writable,
          onChange,
          t,
        })),
        h('section', { style: { display: 'flex', flexDirection: 'column', gap: '10px' } },
          h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '12px' } },
            h('strong', null, t('reviewersTitle')),
            h('button', { type: 'button', style: tabStyle(false), disabled: saving || !writable || reviewerRows.length >= 8, onClick: addReviewer }, t('addReviewer')),
          ),
          h('p', { style: styles.status }, t('reviewersHint')),
          reviewerRows.map((reviewer, index) => h('div', { key: reviewer.id + ':' + index, style: { padding: '10px 0', borderBottom: '1px solid var(--dsw-alias-border-l1)' } },
            h('div', { style: styles.grid },
              h('label', { style: styles.field }, h('span', { style: styles.fieldLabel }, t('reviewerIdLabel')), h('input', { style: styles.select, value: reviewer.id ?? '', disabled: saving || !writable, onChange: event => changeReviewer(index, { id: event.target.value }) })),
              h('label', { style: styles.field }, h('span', { style: styles.fieldLabel }, t('reviewerNameLabel')), h('input', { style: styles.select, value: reviewer.name ?? '', disabled: saving || !writable, onChange: event => changeReviewer(index, { name: event.target.value }) })),
              h('label', { style: styles.field }, h('span', { style: styles.fieldLabel }, t('reviewerFocusLabel')), h('input', { style: styles.select, value: reviewer.focus ?? '', disabled: saving || !writable, onChange: event => changeReviewer(index, { focus: event.target.value }) })),
              h('label', { style: { ...styles.field, flexDirection: 'row', alignItems: 'center', gap: '8px' } }, h('input', { type: 'checkbox', checked: reviewer.enabled !== false, disabled: saving || !writable, onChange: event => changeReviewer(index, { enabled: event.target.checked }) }), h('span', { style: styles.fieldLabel }, t('enabledLabel'))),
            ),
            h(RoleCard, {
              role: { key: 'reviewer-' + index, labelKey: 'reviewerNameLabel', hintKey: 'reviewerFocusLabel' },
              catalog: state.catalog,
              value: { provider: reviewer.provider ?? '', model: reviewer.model ?? '', reasoningEffort: reviewer.reasoningEffort ?? '', thresholdRatio: reviewer.thresholdRatio ?? 0.8 },
              disabled: saving || !writable,
              onChange: (_key, next) => changeReviewer(index, next),
              t,
            }),
            h('button', { type: 'button', style: tabStyle(false), disabled: saving || !writable || reviewerRows.length <= 1, onClick: () => removeReviewer(index) }, t('removeReviewer')),
          )),
          h('button', { type: 'button', style: tabStyle(false), disabled: saving || !writable || !reviewerDirty, onClick: saveReviewers }, t('saveReviewers')),
        ),
        h('section', { style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
          h('strong', null, t('leadSectionTitle')),
          h(ThresholdField, { value: values.lead?.thresholdRatio ?? 0.6, disabled: saving || !writable, onCommit: ratio => onChange('lead', { ...values.lead, thresholdRatio: ratio }), t }),
          h('p', { style: styles.status }, t('leadTiming')),
        ),
        h('section', { style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
          h('strong', null, t('diagLabel')),
          h('p', { style: styles.status }, ['main', 'sidebar.panellist', 'settings.section'].map(name => name + '=' + (SLOT_STATUS[name] ?? 'pending')).join(' · ')),
          h('button', { type: 'button', style: tabStyle(false), onClick: () => { const layout = ctx?.get?.('layout'); if (layout && typeof layout.selectPanel === 'function') layout.selectPanel('taskflow') } }, t('openBoard')),
        ),
        notice === null ? null : h('p', { style: notice.kind === 'ok' ? styles.ok : styles.error }, notice.text),
        state.catalog === null
          ? h('p', { style: styles.status },
            t('catalogUnavailable')
            + (state.catalogError === null || state.catalogError === undefined ? '' : `（${state.catalogError}）`))
          : null,
      )
    }

    /** Last workspace the user picked, so a session view keeps that project across mounts. */
    let preferredWorkspaceId = null

    /**
     * Host Remote carrier shared by every generated client namespace: the gateway
     * invokes unary methods as POST `/api/<namespace>/<method>` and this plugin
     * reaches the same endpoints on the same carrier.
     */
    const TASKFLOW_RPC_CHANNEL = '/api'
    /** A carrier that never settles must become a retryable failure, never an eternal skeleton. */
    const TASKFLOW_RPC_TIMEOUT_MS = 20000

    /**
     * Accept both shapes a Remote carrier can hand back: the gateway's
     * `{ ok, value }` envelope and a bare payload (`{ ok, count, tasks }` as
     * `queryWorkspace` returns it). An unexpected shape is an explicit error
     * carrying the fields that did arrive instead of a silently empty board.
     */
    function unwrapRemote(response, rejectedMessage, failedMessage) {
      const preview = value => {
        try { return String(JSON.stringify(value) ?? value).slice(0, 240) } catch { return String(value) }
      }
      if (response === null || typeof response !== 'object') {
        throw new Error(failedMessage + '（' + typeof response + '）')
      }
      if (response.ok === false) {
        const detail = response.error?.message ?? response.error
        throw new Error((typeof detail === 'string' && detail ? detail : rejectedMessage) + ' [' + preview(response) + ']')
      }
      const payload = Object.prototype.hasOwnProperty.call(response, 'value') ? response.value : response
      if (payload === null || typeof payload !== 'object') throw new Error(failedMessage + ' [' + preview(response) + ']')
      if (payload.ok === false) {
        const detail = payload.error?.message ?? payload.error
        throw new Error((typeof detail === 'string' && detail ? detail : failedMessage) + ' [' + preview(payload) + ']')
      }
      return payload
    }

    /**
     * Call one `taskflow/*` endpoint over the page's own RPC carrier.
     *
     * The board used to mount a hand-written client contribution with
     * `ctx.remote.$mount(...)` before every call. That mount is a shared,
     * serialized mutation on the client gateway: while an earlier mount is
     * pending (or a duplicate package is rejected) the returned promise never
     * settles, so the board sat on its loading skeleton forever with no error
     * to show. The Host half already exports `taskflow/query` and
     * `taskflow/prepare` as ordinary Typert SRC endpoints, so the page can call
     * them on the exact carrier the gateway itself uses (`POST /api/<ns>/<m>`),
     * with a bounded timeout that turns a stuck carrier into a retryable
     * failure instead of a silent one.
     */
    async function taskflowRpc(ctx, endpoint, request, t, rejectedKey, failedKey) {
      const rpc = ctx?.get?.('connection')?.rpc
      if (!rpc || typeof rpc.call !== 'function') throw new Error(t('errNoConnection'))
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(new Error('timeout')), TASKFLOW_RPC_TIMEOUT_MS)
      try {
        const response = await rpc.call(TASKFLOW_RPC_CHANNEL, endpoint, { args: { request } }, controller.signal)
        return unwrapRemote(response, t(rejectedKey), t(failedKey))
      } catch (error) {
        if (controller.signal.aborted) {
          throw new Error(`${t('errRpcTimeout')}（${endpoint}，${Math.round(TASKFLOW_RPC_TIMEOUT_MS / 1000)}s）`)
        }
        throw error
      } finally {
        clearTimeout(timer)
      }
    }

    async function taskflowQuery(ctx, workspaceId, params = {}, t) {
      return taskflowRpc(ctx, 'taskflow/query', { workspaceId, ...params }, t, 'errQueryRejected', 'errQueryFailed')
    }

    /**
     * Prepare one REGISTERED workspace id before any create/resume of its lead: restores the
     * ledger's stored preset definitions into the Host registry. The GUARANTEE BOUNDARY is
     * explicit: only AFTER this resolves successfully is the dynamic lead preset resolvable —
     * while it fails or the client is disconnected there is NO guarantee and no time bound,
     * so failures surface as a retryable hint, never as a promise of readiness.
     */
    async function taskflowPrepare(ctx, workspaceId, t) {
      return taskflowRpc(ctx, 'taskflow/prepare', { workspaceId }, t, 'errPrepareRejected', 'errPrepareFailed')
    }

    /**
     * Decorative icon for the `sidebar.panellist` row. The sidebar owns the
     * button and its accessible label; it renders this glyph with the row's
     * requested square edge (`size`) and selection state (`active`), exactly as
     * the shipped schedule/plugins panel rows do.
     */
    function PanelIcon(props) {
      const { size } = props
      return h('svg', {
        width: size, height: size, viewBox: '0 0 16 16', fill: 'none',
        stroke: 'currentColor', strokeWidth: 1.4, strokeLinecap: 'round', strokeLinejoin: 'round',
        'aria-hidden': true, focusable: false,
      },
        h('rect', { x: 1.7, y: 2.7, width: 4.6, height: 10.6, rx: 1 }),
        h('rect', { x: 9.7, y: 2.7, width: 4.6, height: 6.6, rx: 1 }),
      )
    }

    function TaskflowBoardSection(props) {
      const { ctx, t, sessionId } = props
      const [workspaces, setWorkspaces] = React.useState([])
      const [workspaceId, setWorkspaceId] = React.useState('')
      const [workspaceError, setWorkspaceError] = React.useState(null)
      const [board, setBoard] = React.useState({ status: 'loading', error: null, tasks: [] })
      const [view, setView] = React.useState('issues')
      const [listView, setListView] = React.useState('issues')
      const [search, setSearch] = React.useState('')
      const [statusFilter, setStatusFilter] = React.useState('all')
      const [detail, setDetail] = React.useState({ status: 'idle', task: null, error: null })
      const [detailTab, setDetailTab] = React.useState('overview')
      const [revision, setRevision] = React.useState('')
      const [files, setFiles] = React.useState([])
      const [selectedPath, setSelectedPath] = React.useState('')
      const [diff, setDiff] = React.useState({ status: 'idle', value: null, error: null })
      const [artifactNotice, setArtifactNotice] = React.useState(null)
      const [prepareNotice, setPrepareNotice] = React.useState(null)

      // One deduplicating prepare per page lifecycle: the SELECTED workspace prepares at most
      // once; a FAILURE drops the id so the next refresh retries it. The set lives in this
      // component instance, so a remount starts a fresh lifecycle.
      const [prepareState] = React.useState({ seen: new Set() })
      // force=true (refresh) skips the lifecycle dedupe and retries a previously failed id.
      const ensurePrepared = async (workspaceId, { force = false } = {}) => {
        const seen = prepareState.seen
        if (!workspaceId || (!force && seen.has(workspaceId))) return
        seen.add(workspaceId)
        try {
          await taskflowPrepare(ctx, workspaceId, t)
          setPrepareNotice(null)
        } catch (error) {
          seen.delete(workspaceId)
          setPrepareNotice({ workspaceId, message: String(error?.message ?? error) })
        }
      }

      React.useEffect(() => {
        let live = true
        try {
          const list = ctx?.get?.('workspaces')?.list
          if (!list || typeof list.getSnapshot !== 'function') {
            setWorkspaceError(t('errWorkspaces'))
            return
          }
          const sync = () => {
            if (!live) return
            const items = list.getSnapshot()?.items ?? []
            setWorkspaces(items)
            setWorkspaceId(current => {
              if (items.some(item => item.workspaceId === current)) return current
              // A conversation-view mount knows its Session, and WorkspaceView.sessionIds
              // links that Session to its Workspace: default to the project the user is
              // actually in instead of the registry's first entry.
              const linked = sessionId === undefined
                ? undefined
                : items.find(item => Array.isArray(item.sessionIds) && item.sessionIds.includes(sessionId))
              const remembered = preferredWorkspaceId === null
                ? undefined
                : items.find(item => item.workspaceId === preferredWorkspaceId)
              return (linked ?? remembered ?? items[0])?.workspaceId ?? ''
            })
          }
          sync()
          const dispose = list.subscribe(sync)
          return () => {
            live = false
            if (typeof dispose === 'function') dispose()
          }
        } catch (error) {
          setWorkspaceError(String(error?.message ?? error))
        }
      }, [ctx])

      // Refresh re-arms the self-heal: the prepare runs in the BACKGROUND — it only restores the
      // project's lead preset for later session creation and must never gate a read-only list.
      // A failed prepare shows the hint without blocking the board.
      const refresh = async id => {
        if (!id) return
        setBoard({ status: 'loading', error: null, tasks: [] })
        void ensurePrepared(id, { force: true })
        try {
          const result = await taskflowQuery(ctx, id, {}, t)
          setBoard({ status: 'ready', error: null, tasks: result.tasks ?? [], project: result.workspace, resultKeys: Object.keys(result).join(', ') })
        } catch (error) {
          setBoard({ status: 'error', error: String(error?.message ?? error), tasks: [] })
        }
      }

      React.useEffect(() => {
        let live = true
        if (!workspaceId) {
          setBoard({ status: 'empty', error: null, tasks: [] })
          return () => { live = false }
        }
        setBoard({ status: 'loading', error: null, tasks: [] })
        // Prepare is bookkeeping for later lead sessions, never a prerequisite of this read.
        void ensurePrepared(workspaceId)
        taskflowQuery(ctx, workspaceId, {}, t).then(result => {
          if (live) setBoard({ status: 'ready', error: null, tasks: result.tasks ?? [], project: result.workspace, resultKeys: Object.keys(result).join(', ') })
        }).catch(error => {
          if (live) setBoard({ status: 'error', error: String(error?.message ?? error), tasks: [] })
        })
        return () => { live = false }
      }, [ctx, workspaceId])

      React.useEffect(() => {
        let live = true
        const task = detail.task
        if (!task || !task.pr?.revisions?.length || !revision) {
          setFiles([])
          setSelectedPath('')
          setDiff({ status: 'idle', value: null, error: null })
          return () => { live = false }
        }
        setFiles([])
        setSelectedPath('')
        setDiff({ status: 'idle', value: null, error: null })
        taskflowQuery(ctx, workspaceId, { taskId: task.id, revision: Number(revision) }, t).then(result => {
          if (live) setFiles(result.files ?? [])
        }).catch(error => {
          if (live) setDiff({ status: 'error', value: null, error: String(error?.message ?? error) })
        })
        return () => { live = false }
      }, [ctx, workspaceId, detail.task?.id, revision])

      const openTask = async (id, sourceView) => {
        setListView(sourceView)
        setView('detail')
        setDetail({ status: 'loading', task: null, error: null })
        setDetailTab('overview')
        setRevision('')
        try {
          const result = await taskflowQuery(ctx, workspaceId, { taskId: id }, t)
          const task = result.task
          setDetail({ status: 'ready', task, error: null })
          const latest = task.pr?.revisions?.at(-1)
          setRevision(latest ? String(latest.index) : '')
        } catch (error) {
          setDetail({ status: 'error', task: null, error: String(error?.message ?? error) })
        }
      }

      const openDiff = async path => {
        if (!detail.task || !revision) return
        setSelectedPath(path)
        setDiff({ status: 'loading', value: null, error: null })
        try {
          const value = await taskflowQuery(ctx, workspaceId, { taskId: detail.task.id, revision: Number(revision), path }, t)
          setDiff({ status: 'ready', value, error: null })
        } catch (error) {
          setDiff({ status: 'error', value: null, error: String(error?.message ?? error) })
        }
      }

      const openArtifact = async artifact => {
        try {
          // Native file opening is a Session Remote endpoint, not a client
          // service: `fileActions` only saves browser blobs, and the open-in-app
          // plugin exposes its path controls through slot faces no settings
          // section can consume. The Host enforces its own workspace-scoped
          // authorization before handing the path to the OS opener.
          const remote = ctx?.get?.('remote')
          const session = remote?.session
          if (!session || typeof session.openWorkspacePath !== 'function') throw new Error(t('errOpenService'))
          const result = await session.openWorkspacePath({ path: artifact.path })
          if (!result?.ok) throw new Error(result?.error?.message ?? t('errOpenFailed'))
          setArtifactNotice(null)
        } catch (error) {
          setArtifactNotice(String(error?.message ?? error))
        }
      }

      const visibleTasks = board.tasks.filter(task => {
        if (view === 'prs' && !task.revisions) return false
        if (statusFilter !== 'all' && task.status !== statusFilter) return false
        const needle = search.trim().toLocaleLowerCase()
        return !needle || String(task.title ?? '').toLocaleLowerCase().includes(needle) || String(task.id).includes(needle)
      })
      const workspacesList = h('label', { className: 'tf-field' },
        h('span', { className: 'tf-label' }, t('projectLabel')),
        h('select', { className: 'tf-select', value: workspaceId, onChange: event => { preferredWorkspaceId = event.target.value; setWorkspaceId(event.target.value); setDetail({ status: 'idle', task: null, error: null }); setView('issues') } },
          workspaces.map(item => h('option', { key: item.workspaceId, value: item.workspaceId }, item.title || item.path || item.workspaceId)),
        ),
      )

      if (workspaceError) return h('div', { style: styles.page }, h('p', { style: styles.error }, workspaceError))
      if (!workspaces.length && board.status !== 'loading') return h('div', { style: styles.page }, h('p', { style: styles.status }, t('noWorkspaces')))

      const currentProject = workspaces.find(item => item.workspaceId === workspaceId)
      // A conversation-view mount IS one project: the Session's own Workspace. The
      // picker only remains for the global panel, which has no Session to derive it
      // from.
      const projectLine = h('div', { className: 'tf-head' },
        h('div', { className: 'tf-project' },
          h('span', { className: 'tf-label' }, t('projectLabel')),
          h('strong', { className: 'tf-project-name' }, currentProject?.title || currentProject?.path || '—'),
          h('span', { className: 'tf-sub' },
            BUILD_STAMP + ' · ' + board.status + ' · ' + board.tasks.length + ' · ws=' + (workspaceId || '—')
            + (board.error ? ' · err=' + String(board.error).slice(0, 160) : '')),
        ),
      )
      const prepareHint = prepareNotice === null ? null
        : h('p', { className: 'tf-warn', role: 'status' },
          t('prepareUnavailable') + (prepareNotice.message ? '（' + prepareNotice.message + '）' : ''))

      if (view !== 'detail') {
        const counts = {}
        for (const task of board.tasks) counts[task.status] = (counts[task.status] ?? 0) + 1
        const chip = (status, label, count) => h('button', {
          key: status ?? 'all',
          type: 'button',
          className: 'tf-chip',
          'aria-pressed': statusFilter === (status ?? 'all'),
          onClick: () => setStatusFilter(status ?? 'all'),
        }, h('span', null, label), h('span', { className: 'tf-chip-count' }, String(count)))
        const chips = [chip(null, t('allStatusesChip'), board.tasks.length)]
        for (const status of STATUS_ORDER) {
          const count = counts[status] ?? 0
          if (count > 0 || statusFilter === status) chips.push(chip(status, statusLabel(status, t), count))
        }
        const rows = visibleTasks.map(task => h('button', {
          key: task.id,
          type: 'button',
          role: 'listitem',
          className: 'tf-row',
          onClick: () => openTask(task.id, view),
        },
          statusBadge(task.status, t),
          h('span', { className: 'tf-row-main' },
            h('span', { className: 'tf-title' }, task.title),
            h('span', { className: 'tf-sub' }, '#' + task.id + (task.owner ? ' · ' + shortId(task.owner) : '')),
          ),
          h('span', { className: 'tf-sub tf-nowrap' }, task.revisions ? 'PR #' + task.id + ' · ' + task.revisions + ' ' + t('prVersionsSuffix') : t('noPr')),
          h('span', { className: 'tf-sub tf-nowrap' }, relativeTime(task.updated, t)),
        ))
        const emptyList = board.status === 'empty' || (board.status === 'ready' && visibleTasks.length === 0)
        return h('div', { className: 'tf-page' },
          h(StyleTag, { key: 'tf-styles' }),
          sessionId === undefined ? h('div', { className: 'tf-head' }, workspacesList) : projectLine,
          prepareHint,
          h('div', { className: 'tf-stats' }, chips),
          h('div', { className: 'tf-toolbar' },
            h('div', { role: 'tablist', className: 'tf-tabs' },
              h('button', { type: 'button', role: 'tab', 'aria-selected': view === 'issues', className: 'tf-tab', onClick: () => setView('issues') }, t('issuesTab')),
              h('button', { type: 'button', role: 'tab', 'aria-selected': view === 'prs', className: 'tf-tab', onClick: () => setView('prs') }, t('prsTab')),
            ),
            h('input', { className: 'tf-input tf-grow', type: 'search', placeholder: t('searchPlaceholder'), value: search, onChange: event => setSearch(event.target.value) }),
            h('select', { className: 'tf-select', value: statusFilter, onChange: event => setStatusFilter(event.target.value), 'aria-label': t('allStatuses') },
              h('option', { value: 'all' }, t('allStatuses')),
              STATUS_ORDER.map(value => h('option', { key: value, value }, statusLabel(value, t))),
            ),
            h('button', { type: 'button', className: 'tf-btn', onClick: () => refresh(workspaceId) }, t('refresh')),
          ),
          board.status === 'loading'
            ? h('div', { className: 'tf-list' }, [0, 1, 2].map(index => h('div', { key: index, className: 'tf-skeleton' })))
            : null,
          board.status === 'error' ? h('div', { className: 'tf-error', role: 'alert' }, board.error) : null,
          emptyList
            ? h('div', { className: 'tf-empty' },
              h('strong', null, board.tasks.length === 0 ? t('emptyBoardTitle') : t('noMatchingTasks')),
              board.tasks.length === 0 ? h('span', null, t('emptyBoardHint')) : null,
              board.status === 'ready' && board.tasks.length === 0
                ? h('span', { className: 'tf-sub' }, t('diagnosticsLabel') + ' · workspace=' + (workspaceId || '—') + ' · ' + t('resultKeysLabel') + '=' + (board.resultKeys ?? '—'))
                : null,
            )
            : null,
          board.status === 'ready' && visibleTasks.length > 0
            ? h('div', { className: 'tf-list', role: 'list', 'aria-label': view === 'issues' ? t('issuesTab') : t('prsTab') }, rows)
            : null,
        )
      }

      const task = detail.task
      const currentRevision = task?.pr?.revisions?.find(item => item.index === Number(revision))
      const overview = task ? h('div', { className: 'tf-sections' },
        h('section', { className: 'tf-card' },
          h('div', { className: 'tf-section-title' }, t('acceptanceTitle')),
          task.acceptance?.length
            ? h('ul', { className: 'tf-checklist' }, task.acceptance.map((line, index) => h('li', { key: index },
              h('span', { className: 'tf-check-mark', 'aria-hidden': true }, '✓'),
              h('span', null, line))))
            : h('span', { className: 'tf-sub' }, t('noAcceptance')),
        ),
        currentRevision ? h('section', { className: 'tf-card' },
          h('div', { className: 'tf-section-title' }, t('reviewChecksTitle')),
          h('div', { className: 'tf-rows' },
            currentRevision.reviewers.map(reviewer => {
              const review = currentRevision.reviews.find(item => item.reviewerId === reviewer.id)
              return h('div', { key: reviewer.id, className: 'tf-row-plain' },
                h('span', null, reviewer.name || reviewer.id),
                verdictBadge(review?.verdict, t))
            }),
            currentRevision.checks.map((check, index) => h('div', { key: check.name + index, className: 'tf-row-plain' },
              h('span', null, check.name),
              checkBadge(check.exitCode, t))),
          ),
        ) : null,
        h('section', { className: 'tf-card' },
          h('div', { className: 'tf-section-title' }, t('taskInfoTitle')),
          h('div', { className: 'tf-rows' },
            h('div', { className: 'tf-row-plain' }, h('span', { className: 'tf-sub' }, t('statusPrefix')), statusBadge(task.status, t)),
            task.dependsOn?.length ? h('div', { className: 'tf-row-plain' }, h('span', { className: 'tf-sub' }, t('dependenciesLabel')), h('span', null, task.dependsOn.map(id => '#' + id).join(', '))) : null,
            task.requiredChecks?.length ? h('div', { className: 'tf-row-plain' }, h('span', { className: 'tf-sub' }, t('requiredChecksTitle')), h('span', null, task.requiredChecks.join(', '))) : null,
            task.worktree ? h('div', { className: 'tf-row-plain' }, h('span', { className: 'tf-sub' }, t('worktreeLabel')), h('code', { className: 'tf-code' }, task.worktree)) : null,
            h('div', { className: 'tf-row-plain' }, h('span', { className: 'tf-sub' }, t('updatedPrefix')), h('span', null, relativeTime(task.updated, t))),
          ),
        ),
      ) : null
      // Timeline events persist their copy under `body` (the ledger `event()` contract, mirrored
      // verbatim by queryTask); the feedback body therefore renders here.
      const timeline = task ? h('div', { className: 'tf-card' },
        task.timeline.length
          ? h('div', { className: 'tf-tl' }, task.timeline.map((event, index) => h('div', { key: event.id || event.at + index, className: 'tf-tl-item' },
            h('span', { className: 'tf-tl-time' }, event.at || ''),
            h('div', { className: 'tf-tl-body' },
              h('span', { className: 'tf-tag' }, event.kind || t('activityLabel')),
              h('div', { className: 'tf-tl-text' }, event.body ?? '')))))
          : h('span', { className: 'tf-sub' }, t('noActivity')),
      ) : null
      const changes = task?.pr?.revisions?.length ? h('div', { className: 'tf-split' },
        h('div', { className: 'tf-sections' },
          h('label', { className: 'tf-field' },
            h('span', { className: 'tf-label' }, t('prRevisionLabel')),
            h('select', { className: 'tf-select', value: revision, onChange: event => setRevision(event.target.value) },
              task.pr.revisions.map(item => h('option', { key: item.index, value: String(item.index) }, 'r' + item.index + ' · ' + shortId(item.head)))),
          ),
          files.length
            ? h('div', { className: 'tf-rows' }, files.map(file => h('button', { key: file.path, type: 'button', className: 'tf-file', onClick: () => openDiff(file.path) },
              h('span', { className: 'tf-file-path' }, file.path,
                file.previousPath ? h('span', { className: 'tf-sub tf-block' }, t('fromPathPrefix') + file.previousPath) : null),
              h('span', { className: 'tf-tag' }, file.status))))
            : null,
          currentRevision?.artifacts?.length
            ? h('section', { className: 'tf-card' },
              h('div', { className: 'tf-section-title' }, t('artifactsTitle')),
              currentRevision.artifacts.map(item => h('button', { key: item.id, type: 'button', className: 'tf-file', onClick: () => openArtifact(item) },
                h('span', null, item.label),
                h('span', { className: 'tf-sub' }, item.size + ' B'))))
            : null,
          artifactNotice ? h('div', { className: 'tf-error' }, artifactNotice) : null,
        ),
        h('div', { className: 'tf-diff-pane' },
          diff.status === 'loading' ? h('span', { className: 'tf-sub' }, t('loadingDiff')) : null,
          diff.status === 'error' ? h('div', { className: 'tf-error' }, diff.error) : null,
          diff.status === 'ready'
            ? h('div', { className: 'tf-diff-pane' },
              h('div', { className: 'tf-diff-head' },
                h('span', { className: 'tf-tag' }, diff.value.kind || 'text'),
                h('span', { className: 'tf-sub' }, (diff.value.reason ? diff.value.reason + ' · ' : '') + shortId(diff.value.head))),
              diff.value.kind === 'text' ? h('pre', { className: 'tf-diff' }, diff.value.patch) : null)
            : h('div', { className: 'tf-empty' }, selectedPath ? t('pickFilePrompt') : t('pickFile')),
        ),
      ) : h('div', { className: 'tf-empty' }, t('noRevisions'))

      return h('div', { className: 'tf-page' },
        h(StyleTag, { key: 'tf-styles' }),
        h('div', { className: 'tf-toolbar' },
          h('button', { type: 'button', className: 'tf-btn', onClick: () => { setView(listView); setDetail({ status: 'idle', task: null, error: null }) } }, t('backToList')),
          h('div', { role: 'tablist', className: 'tf-tabs' },
            [['overview', 'tabOverview'], ['timeline', 'tabTimeline'], ['changes', 'tabChanges']].map(([id, key]) => h('button', { key: id, type: 'button', role: 'tab', 'aria-selected': detailTab === id, className: 'tf-tab', onClick: () => setDetailTab(id) }, t(key))),
          ),
        ),
        detail.status === 'loading' ? h('span', { className: 'tf-sub' }, t('loadingDetail')) : null,
        detail.status === 'error' ? h('div', { className: 'tf-error', role: 'alert' }, detail.error) : null,
        detail.status === 'ready' ? h('div', { className: 'tf-sections' },
          h('div', { className: 'tf-head' },
            h('h1', { className: 'tf-h1' },
              h('span', { className: 'tf-id' }, '#' + task.id),
              h('span', null, task.title),
              statusBadge(task.status, t)),
          ),
          h('div', { className: 'tf-meta' },
            currentRevision ? h('span', null, t('branchLabel') + ' ' + (currentRevision.branch || '')) : null,
            task.bindings && Object.keys(task.bindings).length
              ? h('span', null, Object.values(task.bindings).map(binding => binding?.name).filter(Boolean).join(' · '))
              : null,
            h('span', null, t('updatedPrefix') + relativeTime(task.updated, t)),
          ),
          task.description ? h('p', { className: 'tf-desc' }, task.description) : null,
          detailTab === 'overview' ? overview : detailTab === 'timeline' ? timeline : changes,
        ) : null,
      )
    }

    return {
      // `remote.session` / `ctx.locale` are nested service paths, and cordis
      // gates a nested read on the *declaration*, not on `ctx.get`: reading
      // `remote.session` from a plugin that only declared `remote` throws
      // `cannot get property "remote.session" without inject`
      // (`cordis/lib/index.js:1257`). The shipped settings pages declare the
      // same pair (`dsh-client-ui-settings-subagent`: `['slots','locale',
      // 'remote','remote.session','configForms']`), so this mirrors them plus
      // `workspaces` (board picker) and `connection` (the page RPC carrier the
      // board reads Taskflow data through — see `taskflowRpc`).
      inject: ['slots', 'locale', 'remote', 'remote.session', 'configForms', 'workspaces', 'connection'],
      apply(ctx) {
        const t = ctx.locale.bind(LOCALE_NS)
        ctx.effect(() => ctx.locale.register(LOCALE_NS, { zh, en }), 'taskflow: dictionaries')
        // The section components receive the client context and the bound
        // translate function as props; `t` reads the ACTIVE locale at call
        // time, so a locale switch re-renders the same components localized.
        const Section = (ownerProps) => h(TaskflowRolesSection, { ...ownerProps, ctx, t })
        const Board = (ownerProps) => h(TaskflowBoardSection, { ...ownerProps, ctx, t })
        // The board does NOT mount a client-side Remote namespace: `taskflowRpc`
        // calls the Host's SRC endpoints on the shared `/api` carrier directly.
        // A hand-mounted contribution used to gate every read behind the client
        // gateway's serialized mount queue, which is exactly how the board could
        // stay on its loading skeleton forever without an error.
        // Main panel + sidebar navigation: the shipped pattern for a plugin page
        // outside Settings (`dsh-client-ui-schedule`: `main` key + matching
        // `sidebar.panellist` row; the sidebar derives the nav entry from the
        // registration metadata and owns the button and selection).
        ctx.slots.inject('main', () => registerSlot('main', () => ctx.slots.register({
          name: 'main',
          key: PANEL_ID,
          locale: LOCALE_NS,
        }, Board)))
        ctx.slots.inject('sidebar.panellist', () => registerSlot('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist',
          id: PANEL_ID,
          order: 20,
          locale: LOCALE_NS,
          label: () => t('panelLabel'),
        }, PanelIcon)))
        // The board also rides the conversation view tab row (对话 / 轨迹 / 统计 …):
        // `conversation.view` is the shipped seat for a registered target View.
        ctx.slots.inject('conversation.view', () => registerSlot('conversation.view', () => ctx.slots.register({
          name: 'conversation.view',
          id: PANEL_ID,
          order: 30,
          locale: LOCALE_NS,
          label: () => t('panelLabel'),
        }, Board)))
        // Settings keeps the roles configuration page.
        ctx.slots.inject('settings.section', () => registerSlot('settings.section', () => ctx.slots.register({
          name: 'settings.section',
          id: 'taskflow-roles',
          order: 21,
          locale: LOCALE_NS,
          label: () => t('settingsRolesLabel'),
        }, Section)))
      },
    }
  },
})
