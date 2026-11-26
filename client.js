window.__ModuleLoader__.load({
  id: 'dsh-codex-cli-native',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const namespace = 'codexCliNative';
    const formId = 'codex-cli-native';
    const dictionaries = {
      en: {
        subtitle: 'Works with whichever auth or provider your official Codex CLI uses (ChatGPT subscription, official API key, or third-party sub2api / custom provider configured in CODEX_HOME).',
        loading: 'Loading Codex CLI configuration…',
        unavailable: 'Configuration form is currently unavailable.',
        readOnly: 'Configuration is read-only and cannot be edited here.',
        executableLabel: 'Codex CLI executable',
        executablePlaceholder: 'Optional: auto-detect ChatGPT.app CLI on macOS or codex in PATH',
        executableHint: 'Leave blank to auto-detect on macOS (ChatGPT.app bundled CLI first, then codex in PATH), or enter a command name or absolute path.',
        codexHomeLabel: 'CODEX_HOME directory',
        codexHomePlaceholder: '/Users/yourname/.codex',
        codexHomeHint: 'Optional. Absolute path to your Codex login and configuration directory (leave blank for default ~/.codex; do not use ~).',
        invalidCodexHome: 'CODEX_HOME must be an absolute path (for example /Users/yourname/.codex or C:\\Users\\yourname\\.codex) and must not start with ~.',
        save: 'Save',
        saving: 'Saving…',
        reset: 'Reset to defaults',
        saveSuccess: 'Saved and applied immediately. Run /codex-cli-status in chat to check status and refresh the model list.',
        resetSuccess: 'Reset to defaults and applied immediately. Run /codex-cli-status in chat to check status and refresh the model list.',
        saveRejected: 'Could not save changes because the configuration changed or was rejected. Please review and try again.',
        saveFailed: 'Failed to save configuration. Please check your input and try again.',
      },
      zh: {
        subtitle: '适用于本机官方 Codex CLI 当前使用的任意鉴权或服务商（ChatGPT 订阅、官方 API Key，或 CODEX_HOME 中配置的第三方 sub2api / 自定义 Provider）。',
        loading: '正在读取 Codex CLI 配置…',
        unavailable: '当前无法读取配置表单。',
        readOnly: '当前配置为只读，无法在此修改。',
        executableLabel: 'Codex CLI 可执行文件',
        executablePlaceholder: '可选：留空则优先使用 macOS ChatGPT.app 内置 CLI 或 PATH 中的 codex',
        executableHint: '留空时在 macOS 上优先查找 ChatGPT.app 内置 CLI，否则查找 PATH 中的 codex；也可填写命令名或绝对路径。',
        codexHomeLabel: 'CODEX_HOME 目录',
        codexHomePlaceholder: '/Users/yourname/.codex',
        codexHomeHint: '可选。Codex 登录与配置目录的绝对路径（留空使用默认 ~/.codex；不可填写以 ~ 开头的路径）。',
        invalidCodexHome: 'CODEX_HOME 必须是绝对路径（例如 /Users/yourname/.codex 或 C:\\Users\\yourname\\.codex），且不能以 ~ 开头。',
        save: '保存',
        saving: '正在保存…',
        reset: '恢复默认',
        saveSuccess: '已保存并立即生效；可在对话中运行 /codex-cli-status 查看状态并刷新模型列表。',
        resetSuccess: '已恢复默认设置并立即生效；可在对话中运行 /codex-cli-status 查看状态并刷新模型列表。',
        saveRejected: '保存未生效（配置可能已变更或被拒绝），请确认后重试。',
        saveFailed: '保存失败，请检查输入后重试。',
      },
    };

    const css = `.codex-cli-config{color:var(--dsw-alias-label-primary);display:grid;gap:12px;max-width:540px;font-size:14px}
.codex-cli-config p{margin:0;color:var(--dsw-alias-label-secondary);line-height:1.5}
.codex-cli-config .field{display:grid;gap:6px}
.codex-cli-config label{display:grid;gap:6px;font-weight:500}
.codex-cli-config .hint{font-size:12px}
.codex-cli-config input,.codex-cli-config button{font:inherit;border-radius:8px;border:1px solid var(--dsw-alias-border-l3);padding:8px 12px;color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-layer-3)}
.codex-cli-config input{width:100%;box-sizing:border-box}
.codex-cli-config input:disabled{opacity:.55;cursor:not-allowed}
.codex-cli-config .actions{display:flex;flex-wrap:wrap;gap:8px}
.codex-cli-config button{cursor:pointer}
.codex-cli-config button.primary{border-color:var(--dsw-alias-state-business-primary)}
.codex-cli-config button:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}
.codex-cli-config button:disabled{opacity:.55;cursor:not-allowed}
.codex-cli-config button:focus-visible,.codex-cli-config input:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:2px}
.codex-cli-config .error{color:var(--dsw-alias-state-error-primary)}
.codex-cli-config .success{color:var(--dsw-alias-state-business-primary)}`;

    function stringValue(value) {
      return typeof value === 'string' ? value : '';
    }

    function isAbsolutePath(value) {
      return value.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(value);
    }

    function readSnapshot(form) {
      if (!form || typeof form.getSnapshot !== 'function') {
        return { status: 'unavailable', value: {}, revision: undefined, writable: false };
      }
      const snap = form.getSnapshot();
      if (!snap || typeof snap !== 'object') {
        return { status: 'unavailable', value: {}, revision: undefined, writable: false };
      }
      return snap;
    }

    function ConfigPage({ t, configForms }) {
      const form = configForms && typeof configForms.get === 'function' ? configForms.get(formId) : null;
      const [snap, setSnap] = React.useState(() => readSnapshot(form));
      const [executable, setExecutable] = React.useState(() => stringValue(snap.value?.executable));
      const [codexHome, setCodexHome] = React.useState(() => stringValue(snap.value?.codexHome));
      const [dirty, setDirty] = React.useState(false);
      const [saving, setSaving] = React.useState(false);
      const [feedback, setFeedback] = React.useState(null);
      const aliveRef = React.useRef(false);
      const savingRef = React.useRef(false);

      React.useEffect(() => {
        aliveRef.current = true;
        setSnap(readSnapshot(form));
        if (!form || typeof form.subscribe !== 'function') {
          return () => { aliveRef.current = false; };
        }
        const unsubscribe = form.subscribe(() => {
          if (!aliveRef.current) return;
          setSnap(readSnapshot(form));
        });
        return () => {
          aliveRef.current = false;
          if (typeof unsubscribe === 'function') unsubscribe();
        };
      }, [form]);

      const isLoading = snap.status === 'loading';
      const isReady = snap.status === 'ready';
      const isWritable = isReady && Boolean(snap.writable);
      const savedExecutable = isReady ? stringValue(snap.value?.executable) : '';
      const savedCodexHome = isReady ? stringValue(snap.value?.codexHome) : '';

      React.useEffect(() => {
        if (!isReady || dirty) return;
        setExecutable(savedExecutable);
        setCodexHome(savedCodexHome);
      }, [isReady, dirty, savedExecutable, savedCodexHome]);

      const nextExecutable = executable.trim();
      const nextCodexHome = codexHome.trim();
      const unchanged = nextExecutable === savedExecutable && nextCodexHome === savedCodexHome;
      const bothEmpty = nextExecutable === '' && nextCodexHome === '' && savedExecutable === '' && savedCodexHome === '';
      const inputsDisabled = !isWritable || saving;
      const saveDisabled = !isWritable || saving || unchanged;
      const resetDisabled = !isWritable || saving || bothEmpty;

      async function runMutation(ops, nextValues, successKey) {
        if (savingRef.current || !isWritable || !form || typeof form.mutate !== 'function') return;
        savingRef.current = true;
        setSaving(true);
        setFeedback(null);
        try {
          const ok = await form.mutate(ops, snap.revision);
          if (!aliveRef.current) return;
          if (ok) {
            setExecutable(nextValues.executable);
            setCodexHome(nextValues.codexHome);
            setDirty(false);
            setFeedback({ kind: 'success', text: t(successKey) });
          } else {
            setFeedback({ kind: 'error', text: t('saveRejected') });
          }
        } catch {
          if (!aliveRef.current) return;
          setFeedback({ kind: 'error', text: t('saveFailed') });
        } finally {
          savingRef.current = false;
          if (aliveRef.current) setSaving(false);
        }
      }

      async function handleSave() {
        if (saveDisabled) return;
        if (nextCodexHome && (nextCodexHome.startsWith('~') || !isAbsolutePath(nextCodexHome))) {
          setFeedback({ kind: 'error', text: t('invalidCodexHome') });
          return;
        }
        await runMutation(
          [
            { op: 'set', path: ['executable'], value: nextExecutable },
            { op: 'set', path: ['codexHome'], value: nextCodexHome },
          ],
          { executable: nextExecutable, codexHome: nextCodexHome },
          'saveSuccess',
        );
      }

      async function handleReset() {
        if (resetDisabled) return;
        await runMutation(
          [
            { op: 'unset', path: ['executable'] },
            { op: 'unset', path: ['codexHome'] },
          ],
          { executable: '', codexHome: '' },
          'resetSuccess',
        );
      }

      return h('section', { className: 'codex-cli-config' },
        h('style', null, css),
        h('p', null, t('subtitle')),
        isLoading && h('p', { role: 'status', 'aria-live': 'polite' }, t('loading')),
        !isLoading && !isReady && h('p', { className: 'error', role: 'status' }, t('unavailable')),
        isReady && !isWritable && h('p', { role: 'status' }, t('readOnly')),
        h('div', { className: 'field' },
          h('label', null, t('executableLabel'),
            h('input', {
              type: 'text',
              value: executable,
              placeholder: t('executablePlaceholder'),
              disabled: inputsDisabled,
              autoComplete: 'off',
              'aria-label': t('executableLabel'),
              onChange: event => {
                setExecutable(event.target.value);
                setDirty(true);
                setFeedback(null);
              },
            }),
          ),
          h('p', { className: 'hint' }, t('executableHint')),
        ),
        h('div', { className: 'field' },
          h('label', null, t('codexHomeLabel'),
            h('input', {
              type: 'text',
              value: codexHome,
              placeholder: t('codexHomePlaceholder'),
              disabled: inputsDisabled,
              autoComplete: 'off',
              'aria-label': t('codexHomeLabel'),
              onChange: event => {
                setCodexHome(event.target.value);
                setDirty(true);
                setFeedback(null);
              },
            }),
          ),
          h('p', { className: 'hint' }, t('codexHomeHint')),
        ),
        h('div', { className: 'actions' },
          h('button', {
            type: 'button',
            className: 'primary',
            disabled: saveDisabled,
            onClick: handleSave,
          }, saving ? t('saving') : t('save')),
          h('button', {
            type: 'button',
            disabled: resetDisabled,
            onClick: handleReset,
          }, t('reset')),
        ),
        feedback && h('p', {
          className: feedback.kind === 'error' ? 'error' : 'success',
          role: 'status',
          'aria-live': 'polite',
        }, feedback.text),
      );
    }

    return {
      inject: ['slots', 'locale', 'configForms'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(namespace, dictionaries), 'codex-cli-native: locale');
        ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
          name: 'plugins.bundle.config',
          key: 'dsh-codex-cli-native',
          locale: namespace,
        }, props => props?.view === 'page' ? h(ConfigPage, { t: props.t, configForms: ctx.configForms }) : null));
      },
    };
  },
});
