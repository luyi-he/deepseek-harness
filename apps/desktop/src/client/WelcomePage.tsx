/** Desktop welcome presentation; CAS login opens in the system browser. */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { SyntheticEvent } from 'react'
import { Toast } from '@deepseek-ai/dsh-client-ui-primitives/src/client/Toast.tsx'
import type { WelcomeApi, WelcomeNotice } from '../welcome-api.ts'

type Page = 'entry' | 'key' | 'account'

/** Render the ShanghaiTech AI welcome gate with a CAS login entry. */
export function Welcome({ api }: { api: WelcomeApi }) {
  const { messages: m } = api
  const [notice, setNotice] = useState<WelcomeNotice>()
  const [page, setPage] = useState<Page>('entry')
  const [draft, setDraft] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const busyRef = useRef(false)
  const mounted = useRef(true)
  const input = useRef<HTMLInputElement>(null)
  const keyButton = useRef<HTMLButtonElement>(null)
  const focusEntry = useRef(false)

  function navigate(next: Page) {
    setPage(next)
  }

  useEffect(() => {
    mounted.current = true
    document.documentElement.lang = api.id
    document.title = m.welcomeTitle
    void api.takeNotice().then((n) => { if (mounted.current && n !== undefined) setNotice(n) }).catch(() => undefined)
    return () => { mounted.current = false }
  }, [api, m.welcomeTitle])

  useEffect(() => {
    if (page === 'key') input.current?.focus()
    else if (page === 'entry' && focusEntry.current) { focusEntry.current = false; keyButton.current?.focus() }
  }, [page])

  async function saveKey(event: SyntheticEvent) {
    event.preventDefault()
    if (busyRef.current) return
    const value = draft.trim()
    if (!/^[\x21-\x7e]+$/.test(value)) {
      setError(value === '' ? m.welcomeKeyBlank : m.welcomeKeyInvalid)
      return
    }
    busyRef.current = true
    setBusy(true)
    setError('')
    try {
      await api.saveApiKey(value)
      if (mounted.current) setDraft('')
    } catch { if (mounted.current) setError(m.welcomeKeyFailed) }
    finally { busyRef.current = false; if (mounted.current) setBusy(false) }
  }

  async function skip() {
    if (busyRef.current) return
    busyRef.current = true
    setBusy(true)
    try { await api.skip() } catch { /* window may already be closed */ }
    finally { busyRef.current = false; if (mounted.current) setBusy(false) }
  }

  async function startCasLogin() {
    try { await api.startSignIn() } catch { /* browser may have failed to open */ }
  }

  const heading = page === 'entry' ? 'welcome-heading' : page === 'key' ? 'key-title' : 'auth-status'
  const dismissNotice = useCallback((): void => { setNotice(undefined) }, [])

  return <>
    {notice !== undefined && <Toast text={notice === 'session-expired' ? m.welcomeSessionExpired : m.welcomeCredentialsReset} onDone={dismissNotice} />}
    <div className="titlebar" aria-hidden="true" />
    <main className="welcome" aria-labelledby={heading}>
      <img className="brand" src="assets/welcome-brand.svg" alt={m.welcomeBrand} width="472" height="40" />
      <div id="tagline" className="tagline" hidden={page !== 'entry'}>
        <h1 id="welcome-heading"><span>{m.welcomeTaglineBefore}</span><em>{m.welcomeTaglineBrand}</em><span>{m.welcomeTaglineAfter}</span></h1>
        <p id="welcome-description">{m.welcomeDescription}</p>
      </div>
      <form id="key-form" className="key-form" hidden={page !== 'key'} noValidate onSubmit={(event) => { void saveKey(event) }} aria-busy={busy}>
        <header className="key-heading"><h1 id="key-title">{m.welcomeKeyTitle}</h1><p id="key-description">{m.welcomeKeyDescription}</p></header>
        <div className="key-field">
          <label className="visually-hidden" htmlFor="key-input">{m.welcomeKeyPlaceholder}</label>
          <input ref={input} id="key-input" type="password" autoComplete="new-password" autoCapitalize="off" spellCheck={false} required
            aria-describedby="key-description key-error" aria-invalid={error !== ''} placeholder={m.welcomeKeyPlaceholder}
            value={draft} disabled={busy} onChange={(event) => { setDraft(event.target.value); setError('') }} />
          <p id="key-error" className="key-error" role="alert" hidden={error === ''}>{error}</p>
        </div>
      </form>
      <section id="auth-page" className="key-heading" hidden={page !== 'account'} aria-live="polite">
        <h1 id="auth-status">统一身份认证</h1>
        <p id="auth-description">浏览器已打开上海科技大学统一身份认证页面。在浏览器中完成登录后，回到本窗口点击下方按钮。</p>
      </section>
      <div id="auth-actions" className="actions" hidden={page !== 'account'}>
        <button id="auth-done" className="primary" type="button" onClick={() => { void skip() }}>我已完成登录</button>
        <button id="auth-back" className="secondary" type="button" onClick={() => { navigate('entry') }}>返回</button>
      </div>
      <div id="entry-actions" className="actions" hidden={page !== 'entry'}>
        <button id="sign-in" className="primary" type="button" onClick={() => { navigate('account'); void startCasLogin() }}>{m.welcomeSignIn}</button>
        <button ref={keyButton} id="api-key" className="secondary" type="button" onClick={() => { navigate('key') }}>{m.welcomeApiKey}</button>
      </div>
      <div id="key-actions" className="actions" hidden={page !== 'key'}>
        <button id="save-key" className="primary" type="submit" form="key-form" disabled={busy || draft.trim() === ''}>{m.welcomeKeySave}</button>
        <button id="skip-key" className="secondary" type="button" disabled={busy} onClick={() => { void skip() }}>{m.welcomeKeyLater}</button>
        <button id="back-to-login" className="back" type="button" disabled={busy} onClick={() => {
          if (busyRef.current) return
          setDraft(''); setError(''); focusEntry.current = true; navigate('entry')
        }}>{m.welcomeKeyBack}</button>
      </div>
    </main>
  </>
}
