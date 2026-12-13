import { useEffect, useRef, useState } from 'react';
import type { ConnectState } from '../../shared.ts';
import { setSwitchingMutationsBlocked } from '../api.ts';
import { ActionMenu, type MenuAction } from '../action-menu.tsx';
import { t } from '../i18n.ts';
import { Icon } from '../icons.tsx';
import { setActiveRemoteScope } from '../storage.ts';
import { useConnectAuth } from './provider.tsx';
import { listRelayEnvironments, type RelayEnvironmentRecord } from './relay-client.ts';
import { beginConnectSwitch, isAccountChangedError, isCurrentConnectSwitch } from './session-cleanup.ts';
import type { ConnectApi } from './connect-settings.tsx';

export function ConnectEnvironmentSwitcher({
  connect,
  api,
  onError,
}: {
  connect: ConnectState;
  api: ConnectApi;
  onError?: (error: unknown) => void;
}) {
  const auth = useConnectAuth();
  const [environments, setEnvironments] = useState<RelayEnvironmentRecord[]>([]);
  const [switching, setSwitching] = useState(false);
  const switchOpGenRef = useRef(0);
  const localSwitchSeqRef = useRef(0);

  const activeRemote = connect.activeRemote ?? null;

  const activeAccountId = auth.user?.id ?? null;
  const activeAccountRef = useRef<string | null>(activeAccountId);
  activeAccountRef.current = activeAccountId;

  useEffect(() => {
    switchOpGenRef.current += 1;
    setSwitching(false);
    return () => { switchOpGenRef.current += 1; };
  }, [activeAccountId, connect.remote]);

  useEffect(() => {
    setEnvironments([]);
    if (!connect.enabled || connect.remote || !auth.loaded || !auth.signedIn || !connect.relayUrl) {
      return;
    }
    let cancelled = false;
    let seq = 0;
    let lastFetchAt = 0;
    const refreshList = async () => {
      const run = ++seq;
      lastFetchAt = Date.now();
      try {
        const token = await auth.getRelayToken(connect.clerkJwtTemplate, activeAccountId ?? undefined);
        const list = await listRelayEnvironments(connect.relayUrl, token);
        if (!cancelled && run === seq) setEnvironments(list);
      } catch {
        /* keep quiet in sidebar */
      }
    };
    void refreshList();
    const onChanged = () => { void refreshList(); };
    const onFocus = () => {
      if (Date.now() - lastFetchAt >= 60_000) void refreshList();
    };
    window.addEventListener('papilot:connect-environments-changed', onChanged);
    window.addEventListener('focus', onFocus);
    return () => {
      cancelled = true;
      window.removeEventListener('papilot:connect-environments-changed', onChanged);
      window.removeEventListener('focus', onFocus);
    };
  }, [connect.enabled, connect.remote, connect.linked, connect.relayUrl, connect.clerkJwtTemplate, auth.loaded, auth.signedIn, activeAccountId, auth.getRelayToken]);

  if (!connect.enabled || connect.remote) return null;
  const remoteChoices = environments.filter(
    env => env.environmentId !== connect.environmentId && env.endpoint.httpBaseUrl.startsWith('https://'),
  );
  if (!activeRemote && remoteChoices.length === 0) return null;

  async function switchTo(environmentId: string | null) {
    if (switching) return;
    const initiatingUserId = activeAccountId;
    const opGen = switchOpGenRef.current;
    const localSeq = ++localSwitchSeqRef.current;
    const { switchId, signal } = beginConnectSwitch();
    const isCurrentSwitch = () =>
      isCurrentConnectSwitch(switchId)
      && switchOpGenRef.current === opGen
      && (!initiatingUserId || activeAccountRef.current === initiatingUserId);
    setSwitching(true);
    const blockToken = setSwitchingMutationsBlocked(t('Switching computers…'));
    try {
      let clerkToken = '';
      if (environmentId && auth.signedIn) {
        try {
          clerkToken = await auth.getRelayToken(connect.clerkJwtTemplate, initiatingUserId ?? undefined);
        } catch (tokenErr) {
          if (isAccountChangedError(tokenErr)) throw tokenErr;
        }
      }
      if (!isCurrentSwitch()) {
        setSwitchingMutationsBlocked('', blockToken);
        if (localSwitchSeqRef.current === localSeq && switchOpGenRef.current === opGen) setSwitching(false);
        return;
      }
      await api('/connect/remote/switch', {
        environmentId,
        ...(clerkToken ? { clerkToken } : {}),
        ...(environmentId && initiatingUserId ? { expectedUserId: initiatingUserId } : {}),
      }, signal);
      if (!isCurrentSwitch()) {
        setSwitchingMutationsBlocked('', blockToken);
        if (localSwitchSeqRef.current === localSeq && switchOpGenRef.current === opGen) setSwitching(false);
        return;
      }
      setActiveRemoteScope(environmentId);
      window.location.reload();
    } catch (error) {
      setSwitchingMutationsBlocked('', blockToken);
      if (localSwitchSeqRef.current === localSeq && switchOpGenRef.current === opGen) setSwitching(false);
      if (isCurrentSwitch()) {
        onError?.(error);
      }
    }
  }

  const remoteActions: MenuAction[] = remoteChoices.map(env => ({
    id: env.environmentId,
    icon: 'cloud',
    label: env.label,
    checked: activeRemote?.environmentId === env.environmentId,
    disabled: switching,
    select: activeRemote?.environmentId === env.environmentId ? undefined : () => void switchTo(env.environmentId),
  }));
  if (activeRemote && !remoteChoices.some(env => env.environmentId === activeRemote.environmentId)) {
    remoteActions.unshift({
      id: activeRemote.environmentId,
      icon: 'cloud',
      label: activeRemote.label || activeRemote.environmentId,
      checked: true,
      disabled: switching,
    });
  }

  const actions: MenuAction[] = [
    {
      id: connect.environmentId,
      icon: 'laptop',
      label: connect.label,
      detail: t('This computer'),
      checked: !activeRemote,
      disabled: switching,
      select: activeRemote ? () => void switchTo(null) : undefined,
    },
    ...remoteActions,
  ];

  const currentLabel = activeRemote ? (activeRemote.label || activeRemote.environmentId) : connect.label;

  return (
    <div className={'connect-env-bar' + (activeRemote ? ' is-remote' : '')}>
      <ActionMenu
        label={`${t('Switch computer')}: ${currentLabel}`}
        align="start"
        className="connect-env-switcher"
        actions={actions}
        disabled={switching}
      >
        <Icon name={activeRemote ? 'cloud' : 'laptop'} size={16} />
        <span className="connect-env-switcher-label">{switching ? t('Switching…') : currentLabel}</span>
        <Icon name="updown" size={12} />
      </ActionMenu>
    </div>
  );
}
