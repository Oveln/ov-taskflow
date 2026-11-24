window.__ModuleLoader__.load({
  id: 'ov-taskflow',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    /** Settings namespace = the Host row id, which is what `configForms.get()` addresses. */
    const NS = 'taskflow-roles'

    /** Role keys in display order, with the label each row shows. */
    const ROLES = [
      { key: 'design', label: '设计', hint: '读代码、出设计文档' },
      { key: 'implement', label: '实施', hint: '在任务 worktree 里写代码' },
      { key: 'review-a', label: '审核 A', hint: '第一条审核线' },
      { key: 'review-b', label: '审核 B', hint: '第二条审核线' },
    ]

    const styles = {
      page: { display: 'flex', flexDirection: 'column', gap: '20px', padding: '4px 2px' },
      intro: { color: 'var(--dsw-alias-label-secondary)', fontSize: '13px', lineHeight: '1.6', margin: 0 },
      card: {
        border: '1px solid var(--dsw-alias-border-l1)',
        borderRadius: '10px',
        background: 'var(--dsw-alias-bg-layer-1)',
        padding: '14px 16px',
        display: 'flex',
        flexDirection: 'column',
        gap: '10px',
      },
      cardHead: { display: 'flex', alignItems: 'baseline', gap: '8px' },
      roleName: { color: 'var(--dsw-alias-label-primary)', fontSize: '14px', fontWeight: 600 },
      roleHint: { color: 'var(--dsw-alias-label-secondary)', fontSize: '12px' },
      grid: { display: 'grid', gridTemplateColumns: 'repeat(3, minmax(0, 1fr))', gap: '10px' },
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
     * One role row: provider / model / reasoning effort, all driven by the live
     * model catalog so the user can only pick routes that actually exist.
     */
    function RoleCard(props) {
      const { role, catalog, value, disabled, onChange } = props

      const groups = catalog?.groups ?? []
      const providerGroup = groups.find((group) => group.id === value.provider)
      const models = providerGroup?.models ?? []
      const modelEntry = models.find((model) => model.id === value.model)
      const efforts = modelEntry?.reasoning?.efforts ?? []

      const set = (field, next) => onChange(role.key, { ...value, [field]: next })

      return h('div', { style: styles.card },
        h('div', { style: styles.cardHead },
          h('span', { style: styles.roleName }, role.label),
          h('span', { style: styles.roleHint }, role.hint),
        ),
        h('div', { style: styles.grid },
          h('label', { style: styles.field },
            h('span', { style: styles.fieldLabel }, 'Provider'),
            h('select', {
              style: styles.select,
              value: value.provider,
              disabled,
              onChange: (event) => {
                // Switching provider invalidates the model and effort below it.
                set('provider', event.target.value)
              },
            },
              h('option', { value: '' }, '（未设置）'),
              groups.map((group) => h('option', { key: group.id, value: group.id }, group.name || group.id)),
            ),
          ),
          h('label', { style: styles.field },
            h('span', { style: styles.fieldLabel }, 'Model'),
            h('select', {
              style: styles.select,
              value: value.model,
              disabled: disabled || value.provider === '',
              onChange: (event) => set('model', event.target.value),
            },
              h('option', { value: '' }, '（未设置）'),
              models.map((model) => h('option', { key: model.id, value: model.id }, model.name || model.id)),
            ),
          ),
          h('label', { style: styles.field },
            h('span', { style: styles.fieldLabel }, '推理强度'),
            h('select', {
              style: styles.select,
              value: value.reasoningEffort,
              disabled: disabled || efforts.length === 0,
              onChange: (event) => set('reasoningEffort', event.target.value),
            },
              h('option', { value: '' }, efforts.length === 0 ? '（该模型无此项）' : '（模型默认）'),
              efforts.map((effort) => h('option', { key: effort.id, value: effort.id }, effort.name || effort.id)),
            ),
          ),
        ),
      )
    }

    /** The Settings page: four role rows plus a short explanation of when a save applies. */
    function TaskflowRolesSection(props) {
      const ctx = props.ctx
      const [state, setState] = React.useState({ status: 'loading', error: null, catalog: null, form: null })
      const [saving, setSaving] = React.useState(false)
      const [notice, setNotice] = React.useState(null)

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
            if (live) setState({ status: 'error', error: '宿主未提供 configForms 服务', catalog: null, form: null })
            return
          }

          let catalog = null
          try {
            const response = await remote.session.modelCatalog()
            if (response?.ok) catalog = response.value
          } catch (error) {
            // A missing catalog is not fatal: the page still shows the saved
            // values, it just cannot offer a picker.
            catalog = null
          }

          const form = configForms.get(NS)
          if (!form) {
            if (live) setState({ status: 'error', error: `设置命名空间 "${NS}" 未被宿主提供`, catalog, form: null })
            return
          }

          const sync = () => {
            if (!live) return
            const snapshot = form.getSnapshot()
            setState({ status: 'ready', error: null, catalog, form, snapshot })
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

      if (state.status === 'loading') return h('p', { style: styles.intro }, '正在读取模型目录…')
      if (state.status === 'error') return h('p', { style: styles.error }, state.error)

      const form = state.form
      const snapshot = state.snapshot
      const values = snapshot?.value ?? {}
      const writable = snapshot?.writable !== false

      const onChange = async (roleKey, next) => {
        setSaving(true)
        setNotice(null)
        try {
          const ok = await form.set(roleKey, next)
          setNotice(ok === false
            ? { kind: 'error', text: '保存失败：配置已被其他窗口改动，请重试' }
            : { kind: 'ok', text: '已保存，下一次派发生效' })
        } catch (error) {
          setNotice({ kind: 'error', text: `保存失败：${String(error?.message ?? error)}` })
        } finally {
          setSaving(false)
        }
      }

      return h('div', { style: styles.page },
        h('p', { style: styles.intro },
          '把已配置好的模型分配给四个角色。保存后对当前会话的下一次派发生效，不需要新建会话或重启。',
        ),
        ROLES.map((role) => h(RoleCard, {
          key: role.key,
          role,
          catalog: state.catalog,
          value: {
            provider: values[role.key]?.provider ?? '',
            model: values[role.key]?.model ?? '',
            reasoningEffort: values[role.key]?.reasoningEffort ?? '',
          },
          disabled: saving || !writable,
          onChange,
        })),
        notice === null ? null : h('p', { style: notice.kind === 'ok' ? styles.ok : styles.error }, notice.text),
        state.catalog === null
          ? h('p', { style: styles.status }, '模型目录不可用，只能显示已保存的值。')
          : null,
      )
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        // The section component receives the client context as a prop so it can
        // reach `configForms` and `remote` without a global.
        const Section = (ownerProps) => h(TaskflowRolesSection, { ...ownerProps, ctx })
        ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section',
          id: 'taskflow-roles',
          order: 21,
          label: 'Taskflow 角色',
        }, Section))
      },
    }
  },
})
