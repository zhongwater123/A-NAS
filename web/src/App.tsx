import { useEffect, useState } from "react";
import { ErrorBoundary } from "react-error-boundary";

import { onSessionEnded, setSession } from "./api/client";
import { errorText } from "./api/errorMessages";
import type { Session } from "./api.generated";
import { Authentication, AuthMode } from "./auth/Authentication";
import { currentSession, getSetupStatus, logout } from "./auth/api";
import { PasswordChange } from "./auth/PasswordChange";
import { BootSplash } from "./boot/BootSplash";
import { Desktop } from "./desktop/Desktop";
import { DeviceScreenSaver } from "./desktop/DeviceScreenSaver";
import { transferStore } from "./transfers/store";
import "./styles/index.css";
import "./desktop/desktop.module.css";

export default function App() {
  const [session, setSessionState] = useState<Session>();
  const [mode, setMode] = useState<AuthMode>("loading");
  const [setupAttempt, setSetupAttempt] = useState(0);
  const [error, setError] = useState("");
  useEffect(() => {
    let active = true;
    void getSetupStatus()
      .then(async ({ setupRequired, setupAllowed }) => {
        if (!active) return;
        if (setupRequired) setMode(setupAllowed === false ? "setup-elsewhere" : "setup");
        else {
          try {
            const value = await currentSession();
            if (active) setSessionState(value);
          } catch {
            if (active) setMode("login");
          }
        }
      })
      .catch((caught) => {
        if (active) {
          setError(errorText(caught));
          setMode("setup-unavailable");
        }
      });
    return () => {
      active = false;
    };
  }, [setupAttempt]);
  // Browser sessions last 12 hours and any session can be revoked; once
  // polls are rejected, sign in again rather than report a lost connection.
  useEffect(() => {
    if (!session) return;
    return onSessionEnded(() => {
      setSession();
      setSessionState(undefined);
      setError("登录已过期，请重新登录");
      setMode("login");
    });
  }, [session]);
  const retrySetup = () => {
    setError("");
    setMode("loading");
    setSetupAttempt((attempt) => attempt + 1);
  };
  const authenticated = (value: Session) => {
    setError("");
    setSessionState(value);
  };
  const signOut = () => {
    transferStore.reset();
    void logout().finally(() => {
      setSessionState(undefined);
      setMode("login");
    });
  };
  const signedIn = Boolean(session && !session.user.mustChangePassword);
  return (
    <>
      {!session ? (
        <Authentication mode={mode} error={error} onRetrySetup={retrySetup} onAuthenticated={authenticated} />
      ) : session.user.mustChangePassword ? (
        <PasswordChange
          username={session.user.username}
          onChanged={() => setSessionState({ ...session, user: { ...session.user, mustChangePassword: false } })}
          onLogout={signOut}
        />
      ) : (
        // Another account gets a desktop of its own, with nothing left over from this one.
        <Desktop
          key={session.user.id}
          session={session}
          onLogout={signOut}
          onUserChange={(user) => setSessionState((current) => current && { ...current, user })}
        />
      )}
      {/* The sign-in pages have no screen saver but still go black. */}
      <DeviceScreenSaver videos={signedIn} />
      {/* The ident opens an account's desktop; if it fails, the desktop goes on without it. */}
      {signedIn && session && (
        <ErrorBoundary
          fallback={null}
          onError={(error, info) => console.error("A-NAS boot splash failed", error, info.componentStack)}
        >
          <BootSplash key={session.user.id} userId={session.user.id} />
        </ErrorBoundary>
      )}
    </>
  );
}
