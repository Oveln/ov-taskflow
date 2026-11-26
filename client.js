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
      errNoRemote: 'Host 未注册 taskflow.query Remote 服务',
      errQueryRejected: 'Taskflow 查询请求被拒绝', errQueryFailed: 'Taskflow 查询失败',
      prepareUnavailable: '该项目的 Taskflow 主会话暂不可用，直至恢复成功；刷新或工作区变化后会自动重试',
      errPrepareRejected: 'Taskflow 恢复请求被拒绝', errPrepareFailed: 'Taskflow 恢复失败',
      errOpenService: '宿主未提供本机打开服务', errOpenFailed: '无法打开本地产物',
      activityLabel: 'activity',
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
      errNoRemote: 'The Host has not registered the taskflow.query remote service',
      errQueryRejected: 'The Taskflow query request was refused', errQueryFailed: 'The Taskflow query failed',
      prepareUnavailable: 'The Taskflow main session for this project stays unavailable until preparation succeeds; it retries on refresh or workspace changes',
      errPrepareRejected: 'The Taskflow prepare request was refused', errPrepareFailed: 'The Taskflow prepare failed',
      errOpenService: 'The Host does not provide a local-open service', errOpenFailed: 'The local artifact could not be opened',
      activityLabel: 'activity',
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
        notice === null ? null : h('p', { style: notice.kind === 'ok' ? styles.ok : styles.error }, notice.text),
        state.catalog === null
          ? h('p', { style: styles.status },
            t('catalogUnavailable')
            + (state.catalogError === null || state.catalogError === undefined ? '' : `（${state.catalogError}）`))
          : null,
      )
    }

    let remoteReady = null

    async function taskflowQuery(ctx, workspaceId, params = {}, t) {
      if (remoteReady !== null) await remoteReady
      const remote = ctx?.get?.('remote')
      const api = remote?.taskflow
      if (!api || typeof api.query !== 'function') throw new Error(t('errNoRemote'))
      const response = await api.query({ workspaceId, ...params })
      if (!response?.ok) throw new Error(response?.error?.message ?? t('errQueryRejected'))
      if (!response.value?.ok) throw new Error(response.value?.error ?? t('errQueryFailed'))
      return response.value
    }

    /**
     * Prepare one REGISTERED workspace id before any create/resume of its lead: restores the
     * ledger's stored preset definitions into the Host registry. The GUARANTEE BOUNDARY is
     * explicit: only AFTER this resolves successfully is the dynamic lead preset resolvable —
     * while it fails or the client is disconnected there is NO guarantee and no time bound,
     * so failures surface as a retryable hint, never as a promise of readiness.
     */
    async function taskflowPrepare(ctx, workspaceId, t) {
      if (remoteReady !== null) await remoteReady
      const remote = ctx?.get?.('remote')
      const api = remote?.taskflow
      if (!api || typeof api.prepare !== 'function') throw new Error(t('errNoRemote'))
      const response = await api.prepare({ workspaceId })
      if (!response?.ok) throw new Error(response?.error?.message ?? t('errPrepareRejected'))
      if (!response.value?.ok) throw new Error(response.value?.error ?? t('errPrepareFailed'))
      return response.value
    }

    /**
     * The installed Host only exposes a Remote namespace to a page after a
     * client contribution mounts it (`ctx.remote.$mount` — the step every
     * generated `<pkg>/remote` module performs for shipped packages). Static
     * assemblies never mount a plugin's own Host service, so `remote.taskflow`
     * does not exist until this descriptor group is mounted. Hand-written to
     * the shape `dsh-typert-registry#validateInvocation` and the gateway's
     * `requireStrictInputs` accept: strict codecs carry a `create` factory and
     * a type symbol. The client invoke path places arguments by wire name and
     * never parses them locally — real request validation happens on the Host
     * (SRC `src-json` codec), so the local factories only enforce JSON shape.
     */
    const TASKFLOW_REMOTE_CONTRIBUTION = {
      package: 'ov-taskflow',
      descriptors: [{
        id: 'ov-taskflow#taskflow/query',
        service: 'taskflow',
        namespace: 'taskflow',
        method: 'query',
        invocation: { kind: 'direct' },
        parameters: [{
          name: 'request',
          wire: 'request',
          source: 'json',
          codec: {
            mode: 'strict',
            typeSymbol: 'ov-taskflow/types#TaskflowQueryRequest',
            create: () => ({ parse(value) {
              if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new TypeError('taskflow/query 请求必须是对象')
              return value
            } }),
          },
        }],
        result: {
          mode: 'strict',
          typeSymbol: 'ov-taskflow/types#TaskflowQueryResult',
          create: () => ({ parse(value) { return value } }),
        },
      }, {
        id: 'ov-taskflow#taskflow/prepare',
        service: 'taskflow',
        namespace: 'taskflow',
        method: 'prepare',
        invocation: { kind: 'direct' },
        parameters: [{
          name: 'request',
          wire: 'request',
          source: 'json',
          codec: {
            mode: 'strict',
            typeSymbol: 'ov-taskflow/types#TaskflowPrepareRequest',
            create: () => ({ parse(value) {
              if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new TypeError('taskflow/prepare 请求必须是对象')
              return value
            } }),
          },
        }],
        result: {
          mode: 'strict',
          typeSymbol: 'ov-taskflow/types#TaskflowPrepareResult',
          create: () => ({ parse(value) { return value } }),
        },
      }],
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
      const { ctx, t } = props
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

      const tabStyle = active => ({ padding: '7px 10px', border: '1px solid var(--dsw-alias-border-l1)', borderRadius: '4px', color: 'var(--dsw-alias-label-primary)', background: active ? 'var(--dsw-alias-bg-layer-2)' : 'transparent', cursor: 'pointer' })
      const rowStyle = { display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) auto auto', gap: '12px', alignItems: 'center', width: '100%', padding: '10px 4px', border: 0, borderBottom: '1px solid var(--dsw-alias-border-l1)', color: 'var(--dsw-alias-label-primary)', background: 'transparent', textAlign: 'left', cursor: 'pointer' }
      const quiet = { color: 'var(--dsw-alias-label-secondary)', fontSize: '12px' }
      const meta = { color: 'var(--dsw-alias-label-secondary)', fontSize: '12px', whiteSpace: 'nowrap' }

      // One deduplicating prepare per page lifecycle: every workspace id prepares at most once;
      // a FAILURE drops the id so the next list change (or refresh) retries it. The set lives in
      // this component instance, so a remount starts a fresh lifecycle.
      const [prepareState] = React.useState({ seen: new Set() })
      // force=true (refresh) skips the lifecycle dedupe: refresh is the explicit self-heal path,
      // so it ALWAYS prepares before querying and retries a previously failed id.
      const ensurePrepared = async (workspaceId, { force = false } = {}) => {
        const seen = prepareState.seen
        if (!workspaceId || (!force && seen.has(workspaceId))) return
        seen.add(workspaceId)
        try {
          await taskflowPrepare(ctx, workspaceId, t)
          setPrepareNotice(null)
        } catch {
          seen.delete(workspaceId)
          setPrepareNotice(workspaceId)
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
            setWorkspaceId(current => items.some(item => item.workspaceId === current) ? current : (items[0]?.workspaceId ?? ''))
            for (const item of items) void ensurePrepared(item.workspaceId)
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

      // Refresh self-heals: prepare first (its result only gates resolvability of the lead, the
      // query below stays read-only), then query. A failed prepare shows the hint without
      // blocking the board.
      const refresh = async id => {
        if (!id) return
        setBoard({ status: 'loading', error: null, tasks: [] })
        await ensurePrepared(id, { force: true })
        try {
          const result = await taskflowQuery(ctx, id, {}, t)
          setBoard({ status: 'ready', error: null, tasks: result.tasks ?? [], project: result.workspace })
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
        ensurePrepared(workspaceId).then(() => taskflowQuery(ctx, workspaceId, {}, t)).then(result => {
          if (live) setBoard({ status: 'ready', error: null, tasks: result.tasks ?? [], project: result.workspace })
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
      const workspacesList = h('label', { style: styles.field },
        h('span', { style: styles.fieldLabel }, t('projectLabel')),
        h('select', { style: styles.select, value: workspaceId, onChange: event => { setWorkspaceId(event.target.value); setDetail({ status: 'idle', task: null, error: null }); setView('issues') } },
          workspaces.map(item => h('option', { key: item.workspaceId, value: item.workspaceId }, item.title || item.path || item.workspaceId)),
        ),
      )

      if (workspaceError) return h('div', { style: styles.page }, h('p', { style: styles.error }, workspaceError))
      if (!workspaces.length && board.status !== 'loading') return h('div', { style: styles.page }, h('p', { style: styles.status }, t('noWorkspaces')))

      const prepareHint = prepareNotice === null ? null
        : h('p', { style: styles.status, role: 'status' }, t('prepareUnavailable'))

      if (view !== 'detail') {
        return h('div', { style: styles.page },
          workspacesList,
          prepareHint,
          h('div', { style: { display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' } },
            h('div', { role: 'tablist', style: { display: 'flex', gap: '6px' } },
              h('button', { type: 'button', role: 'tab', 'aria-selected': view === 'issues', style: tabStyle(view === 'issues'), onClick: () => setView('issues') }, t('issuesTab')),
              h('button', { type: 'button', role: 'tab', 'aria-selected': view === 'prs', style: tabStyle(view === 'prs'), onClick: () => setView('prs') }, t('prsTab')),
            ),
            h('input', { style: styles.select, type: 'search', placeholder: t('searchPlaceholder'), value: search, onChange: event => setSearch(event.target.value) }),
            h('select', { style: styles.select, value: statusFilter, onChange: event => setStatusFilter(event.target.value), 'aria-label': t('allStatuses') },
              h('option', { value: 'all' }, t('allStatuses')),
              ['implement', 'review', 'changes_requested', 'checks', 'ready', 'paused', 'done', 'closed', 'legacy'].map(value => h('option', { key: value, value }, value)),
            ),
            h('button', { type: 'button', style: tabStyle(false), onClick: () => refresh(workspaceId) }, t('refresh')),
          ),
          board.status === 'loading' ? h('p', { style: styles.status }, t('loadingTasks')) : null,
          board.status === 'error' ? h('p', { style: styles.error }, board.error) : null,
          board.status === 'ready' && visibleTasks.length === 0 ? h('p', { style: styles.status }, t('noMatchingTasks')) : null,
          board.status === 'ready' ? h('div', { role: 'list', 'aria-label': view === 'issues' ? t('issuesTab') : t('prsTab') },
            visibleTasks.map(task => h('button', { key: task.id, type: 'button', role: 'listitem', style: rowStyle, onClick: () => openTask(task.id, view) },
              h('span', null, h('strong', null, task.title), h('span', { style: { ...quiet, display: 'block' } }, 'Issue #' + task.id)),
              h('span', { style: meta }, task.status),
              h('span', { style: meta }, task.revisions ? 'PR #' + task.id + ' · ' + task.revisions + ' ' + t('prVersionsSuffix') : t('noPr')),
            )),
          ) : null,
        )
      }

      const task = detail.task
      const currentRevision = task?.pr?.revisions?.find(item => item.index === Number(revision))
      const overview = task ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '14px' } },
        h('section', null, h('h3', { style: styles.roleName }, task.title), h('p', { style: styles.intro }, task.description || t('noDescription')), h('p', { style: quiet }, t('statusPrefix') + task.status)),
        h('section', null, h('strong', null, t('acceptanceTitle')), task.acceptance?.length ? h('ul', null, task.acceptance.map((line, index) => h('li', { key: index }, line))) : h('p', { style: quiet }, t('unsetText'))),
        currentRevision ? h('section', null,
          h('strong', null, t('reviewChecksTitle')),
          h('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px', marginTop: '8px' } },
            currentRevision.reviewers.map(reviewer => {
              const review = currentRevision.reviews.find(item => item.reviewerId === reviewer.id)
              return h('div', { key: reviewer.id, style: { display: 'flex', justifyContent: 'space-between', gap: '12px' } },
                h('span', null, reviewer.name || reviewer.id), h('span', { style: quiet }, review?.verdict || t('pendingReview')))
            }),
            currentRevision.checks.map((check, index) => h('div', { key: check.name + index, style: { display: 'flex', justifyContent: 'space-between', gap: '12px' } },
              h('span', null, check.name), h('span', { style: quiet }, check.exitCode === 0 ? t('checkPassed') : `${t('checkFailed')} (${check.exitCode})`))),
          ),
        ) : null,
      ) : null
      // Timeline events persist their copy under `body` (the ledger `event()` contract, mirrored
      // verbatim by queryTask); the feedback body therefore renders here.
      const timeline = task ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '10px' } },
        task.timeline.length ? task.timeline.map((event, index) => h('div', { key: event.id || event.at + index, style: { display: 'grid', gridTemplateColumns: '150px minmax(0, 1fr)', gap: '12px', padding: '8px 0', borderBottom: '1px solid var(--dsw-alias-border-l1)' } },
          h('span', { style: quiet }, event.at || ''), h('span', null, (event.kind || t('activityLabel')) + ': ' + (event.body ?? '')))) : h('p', { style: quiet }, t('noActivity'))) : null
      const changes = task?.pr?.revisions?.length ? h('div', { style: { display: 'grid', gridTemplateColumns: 'minmax(180px, 0.35fr) minmax(0, 1fr)', gap: '16px', minHeight: '280px' } },
        h('div', { style: { display: 'flex', flexDirection: 'column', gap: '8px', minWidth: 0 } },
          h('label', { style: styles.field }, h('span', { style: styles.fieldLabel }, t('prRevisionLabel')),
            h('select', { style: styles.select, value: revision, onChange: event => setRevision(event.target.value) }, task.pr.revisions.map(item => h('option', { key: item.index, value: String(item.index) }, 'r' + item.index + ' · ' + String(item.head).slice(0, 8)))),
          ),
          files.map(file => h('button', { key: file.path, type: 'button', style: { ...rowStyle, gridTemplateColumns: 'minmax(0,1fr) auto', padding: '7px 2px' }, onClick: () => openDiff(file.path) },
            h('span', null, file.path, file.previousPath ? h('span', { style: { ...quiet, display: 'block' } }, t('fromPathPrefix') + file.previousPath) : null), h('span', { style: quiet }, file.status))),
          currentRevision?.artifacts?.length ? h('section', null, h('strong', null, t('artifactsTitle')), currentRevision.artifacts.map(item => h('button', { key: item.id, type: 'button', style: { ...rowStyle, gridTemplateColumns: 'minmax(0,1fr) auto' }, onClick: () => openArtifact(item) }, h('span', null, item.label), h('span', { style: quiet }, item.size + ' B')))) : null,
          artifactNotice ? h('p', { style: styles.error }, artifactNotice) : null,
        ),
        h('div', { style: { minWidth: 0, overflow: 'auto' } },
          diff.status === 'loading' ? h('p', { style: styles.status }, t('loadingDiff')) : null,
          diff.status === 'error' ? h('p', { style: styles.error }, diff.error) : null,
          diff.status === 'ready' ? h('div', null,
            h('p', { style: quiet }, (diff.value.kind || 'text') + (diff.value.reason ? ' · ' + diff.value.reason : '') + ' · ' + String(diff.value.head).slice(0, 8)),
            diff.value.kind === 'text' ? h('pre', { style: { margin: 0, padding: '10px', border: '1px solid var(--dsw-alias-border-l1)', borderRadius: '4px', maxHeight: '60vh', overflow: 'auto', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', fontSize: '12px', color: 'var(--dsw-alias-label-primary)' } }, diff.value.patch) : null,
          ) : h('p', { style: styles.status }, selectedPath ? t('pickFilePrompt') : t('pickFile')),
        ),
      ) : h('p', { style: styles.status }, t('noRevisions'))

      return h('div', { style: styles.page },
        workspacesList,
        h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
          h('button', { type: 'button', style: tabStyle(false), onClick: () => { setView(listView); setDetail({ status: 'idle', task: null, error: null }) } }, t('backToList')),
          h('div', { role: 'tablist', style: { display: 'flex', gap: '6px' } },
            [['overview', 'tabOverview'], ['timeline', 'tabTimeline'], ['changes', 'tabChanges']].map(([id, key]) => h('button', { key: id, type: 'button', role: 'tab', 'aria-selected': detailTab === id, style: tabStyle(detailTab === id), onClick: () => setDetailTab(id) }, t(key))),
          ),
        ),
        detail.status === 'loading' ? h('p', { style: styles.status }, t('loadingDetail')) : null,
        detail.status === 'error' ? h('p', { style: styles.error }, detail.error) : null,
        detail.status === 'ready' ? (detailTab === 'overview' ? overview : detailTab === 'timeline' ? timeline : changes) : null,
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
      // `workspaces` (board picker) and `remote.taskflow` (our own mounted
      // namespace below).
      inject: ['slots', 'locale', 'remote', 'remote.session', 'remote.taskflow', 'configForms', 'workspaces'],
      apply(ctx) {
        const t = ctx.locale.bind(LOCALE_NS)
        ctx.effect(() => ctx.locale.register(LOCALE_NS, { zh, en }), 'taskflow: dictionaries')
        // The section components receive the client context and the bound
        // translate function as props; `t` reads the ACTIVE locale at call
        // time, so a locale switch re-renders the same components localized.
        const Section = (ownerProps) => h(TaskflowRolesSection, { ...ownerProps, ctx, t })
        const Board = (ownerProps) => h(TaskflowBoardSection, { ...ownerProps, ctx, t })
        // Mount the taskflow Remote namespace for this page's lifetime. A plugin
        // rebuild re-registers the identical descriptors; the registry rejects a
        // duplicate package, and the surviving registration serves the same
        // endpoint, so a rejected remount is not an error for callers.
        remoteReady = (async () => {
          try {
            const dispose = await ctx.remote.$mount(TASKFLOW_REMOTE_CONTRIBUTION)
            ctx.effect(() => dispose, 'taskflow: remote namespace')
            return null
          } catch (error) {
            const api = ctx?.get?.('remote')?.taskflow
            if (api && typeof api.query === 'function') return null
            return error
          }
        })()
        // Main panel + sidebar navigation: the shipped pattern for a plugin page
        // outside Settings (`dsh-client-ui-schedule`: `main` key + matching
        // `sidebar.panellist` row; the sidebar derives the nav entry from the
        // registration metadata and owns the button and selection).
        ctx.slots.inject('main', () => ctx.slots.register({
          name: 'main',
          key: PANEL_ID,
          locale: LOCALE_NS,
        }, Board))
        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist',
          id: PANEL_ID,
          order: 20,
          locale: LOCALE_NS,
          label: () => t('panelLabel'),
        }, PanelIcon))
        // Settings keeps the roles configuration page.
        ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section',
          id: 'taskflow-roles',
          order: 21,
          locale: LOCALE_NS,
          label: () => t('settingsRolesLabel'),
        }, Section))
      },
    }
  },
})
