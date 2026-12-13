import { ClerkProvider } from '@clerk/react';
import { ClerkAuthBridge, clerkAppearance } from './clerk-bridge.tsx';
import type { ConnectApiFn, ConnectAuthValue } from './provider.tsx';

export default function BrowserClerkShell({
  publishableKey,
  clerkJwtTemplate,
  dark,
  api,
  onSignOut,
  onAuthChange,
}: {
  publishableKey: string;
  clerkJwtTemplate?: string;
  dark: boolean;
  api?: ConnectApiFn;
  onSignOut: () => void;
  onAuthChange: (value: ConnectAuthValue) => void;
}) {
  return (
    <ClerkProvider publishableKey={publishableKey} appearance={clerkAppearance(dark)}>
      <ClerkAuthBridge
        api={api}
        clerkJwtTemplate={clerkJwtTemplate}
        onSignOut={onSignOut}
        onAuthChange={onAuthChange}
      />
    </ClerkProvider>
  );
}
