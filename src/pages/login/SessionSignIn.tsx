import { useId, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { IconAlertTriangle, IconChevronDown, IconInfo, IconLock } from '@/components/ui/icons';
import styles from './LoginForm.module.scss';

export interface SessionSignInProps {
  /** Navigation to Pocket ID has started. */
  redirecting: boolean;
  /** The previous Pocket ID session ended with a 401. */
  expired: boolean;
  /** A failed automatic session connection, shown outside the key form. */
  error?: string;
  keyFormOpen: boolean;
  onSignIn: () => void;
  onKeyFormOpenChange: (open: boolean) => void;
  /** The management key form, shown when the disclosure is open. */
  children: ReactNode;
}

/** Pocket ID as the primary sign-in, with the key form as a secondary option. */
export function SessionSignIn({
  redirecting,
  expired,
  error = '',
  keyFormOpen,
  onSignIn,
  onKeyFormOpenChange,
  children,
}: SessionSignInProps) {
  const { t } = useTranslation();
  const keyFormId = useId();

  return (
    <div className={styles.session}>
      {expired && (
        <p className={styles.notice} role="status" data-stagger>
          <IconInfo size={14} aria-hidden="true" />
          <span>{t('login.session_expired')}</span>
        </p>
      )}

      <div className={styles.actions} data-stagger>
        <button
          type="button"
          className={styles.submit}
          disabled={redirecting}
          aria-busy={redirecting}
          data-state={redirecting ? 'loading' : undefined}
          onClick={onSignIn}
          autoFocus
        >
          <span className={styles.submitContent}>
            {redirecting ? (
              <span className="loading-spinner" aria-hidden="true" />
            ) : (
              <IconLock size={16} aria-hidden="true" />
            )}
            <span>{redirecting ? t('login.session_redirecting') : t('login.session_sign_in')}</span>
          </span>
        </button>
        {error && (
          <p className={styles.error} role="alert" title={error}>
            <IconAlertTriangle size={14} aria-hidden="true" />
            <span>{error}</span>
          </p>
        )}
      </div>

      <div className={styles.divider} data-stagger aria-hidden="true">
        {t('login.session_divider')}
      </div>

      <button
        type="button"
        className={`${styles.textButton} ${styles.disclosure}`}
        aria-expanded={keyFormOpen}
        aria-controls={keyFormId}
        onClick={() => onKeyFormOpenChange(!keyFormOpen)}
        data-stagger
      >
        <span>{t('login.use_management_key')}</span>
        <IconChevronDown size={14} aria-hidden="true" />
      </button>

      <div id={keyFormId} hidden={!keyFormOpen}>
        {keyFormOpen ? children : null}
      </div>
    </div>
  );
}
