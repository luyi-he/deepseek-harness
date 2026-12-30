/**
 * School-account card for the Models page: shows unified-identity login state
 * (inferred from provisioned GenAI routes) and offers the CAS login button.
 * After login the host provisions school models automatically; user-added
 * providers and conversations are preserved.
 */

import { Button } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { useCallback } from 'react'
import type { ReactNode } from 'react'
import styles from './ModelsSection.module.css'

const CAS_LOGIN_URL = 'https://ids.shanghaitech.edu.cn/authserver/login?service='
  + encodeURIComponent('https://bi.shanghaitech.edu.cn/ShenFenRenZheng/Index')

/** Props of {@link SchoolAccountCard}. */
export interface SchoolAccountCardProps {
  /** Whether at least one GenAI school-model route is provisioned. */
  signedIn: boolean
  /** Section copy. */
  t: (key: 'schoolAccount' | 'schoolAccountNotSignedIn' | 'schoolAccountSignedIn' | 'schoolAccountHint' | 'schoolAccountLogin') => string
}

/** Render the school-account banner card. */
export function SchoolAccountCard({ signedIn, t }: SchoolAccountCardProps): ReactNode {
  const openCasLogin = useCallback((): void => { window.open(CAS_LOGIN_URL, '_blank') }, [])
  return (
    <div className={styles['schoolAccountCard']} data-signed-in={signedIn || undefined}>
      <div className={styles['schoolAccountHead']}>
        <span className={styles['rowName']}>{t('schoolAccount')}</span>
        <span className={styles['rowTag']}>{signedIn ? t('schoolAccountSignedIn') : t('schoolAccountNotSignedIn')}</span>
        {signedIn
          ? null
          : (
            <Button
              variant="outline"
              onClick={openCasLogin}
            >
              {t('schoolAccountLogin')}
            </Button>
          )}
      </div>
      <p className={styles['advancedHint']}>{t('schoolAccountHint')}</p>
    </div>
  )
}
