import { lazy, Suspense, useEffect, useState } from 'react';
import { BrowserRouter, Navigate, Route, Routes, useSearchParams } from 'react-router-dom';
import { AuthProvider } from './contexts/AuthContext';
import { useAuth } from './contexts/useAuth';
import { ToastProvider } from './contexts/ToastContext';
import { ConfirmProvider } from './contexts/ConfirmContext';
import { Login } from './pages/Login';
import { Layout } from './components/Layout';
import { EmployeeActivation } from './components/EmployeeActivation';
import { SignupVerification } from './components/SignupVerification';
import { ResetPasswordModal } from './components/ResetPasswordModal';
import { ChangePasswordModal } from './components/ChangePasswordModal';
import { Dashboard } from './pages/Dashboard';
// Every app is loaded on demand. Now that each one owns a route, somebody who
// only ever opens Leave no longer downloads ABA, Banking and the rest to get
// there — which they did when these were imported up front.
const AbaWorkflow = lazy(() => import('./pages/AbaWorkflow').then((m) => ({ default: m.AbaWorkflow })));
const Tools = lazy(() => import('./pages/Tools').then((m) => ({ default: m.Tools })));
const ForexTTApp = lazy(() => import('./pages/ForexTTApp').then((m) => ({ default: m.ForexTTApp })));
const PublicHealthApp = lazy(() => import('./pages/PublicHealthApp').then((m) => ({ default: m.PublicHealthApp })));
// Participants sign in to their own portal, apart from staff accounts.
const ParticipantPortal = lazy(() => import('./pages/ParticipantPortal').then((m) => ({ default: m.ParticipantPortal })));
const Banking = lazy(() => import('./pages/Banking').then((m) => ({ default: m.Banking })));
const Payroll = lazy(() => import('./pages/Payroll').then((m) => ({ default: m.Payroll })));
const Admin = lazy(() => import('./pages/Admin').then((m) => ({ default: m.Admin })));
const LeaveApp = lazy(() => import('./apps/leave/LeaveApp').then((m) => ({ default: m.LeaveApp })));
const PoliciesApp = lazy(() => import('./apps/policies/PoliciesApp').then((m) => ({ default: m.PoliciesApp })));

declare global {
  interface Window {
    handleAuthExpired?: () => void;
  }
}

const SPINNER = (
  <div className="flex h-full min-h-96 items-center justify-center">
    <div className="inline-block h-8 w-8 animate-spin rounded-full border-b-2 border-amber-500"></div>
  </div>
);

function AuthedRoutes() {
  const {user}=useAuth();
  return (
    <Routes>
      <Route element={<Layout />}>
        {/* Every app owns its page from the top: the portal draws the header
            bar and the app's section menu, and the app's own content starts
            immediately below. No app prints a portal-supplied title. */}
        <Route index element={user?.account_type==='employee' ? <Navigate to="/leave" replace /> : <Dashboard />} />
        <Route path="aba/*" element={<AbaWorkflow />} />
        <Route path="banking/*" element={<Banking />} />
        <Route path="payroll/*" element={<Payroll />} />
        <Route path="tools/*" element={<Tools />} />
        <Route path="forex-tt/*" element={<ForexTTApp />} />
        <Route path="fit-for-duty/*" element={<PublicHealthApp />} />
        <Route path="leave/*" element={<LeaveApp />} />
        <Route path="policies/*" element={<PoliciesApp />} />
        <Route path="admin/*" element={<Admin />} />

        {/* Earlier names, kept so saved links and emails still land. */}
        <Route path="hr/*" element={<Navigate to="/leave" replace />} />
        <Route path="wellness/*" element={<Navigate to="/fit-for-duty" replace />} />

        <Route path="*" element={<Navigate to="/" replace />} />
      </Route>
    </Routes>
  );
}

function AppContent() {
  const { isAuthenticated, isLoading, logout, requiresPasswordChange } = useAuth();
  const [activationToken,setActivationToken] = useState<string | null>(()=>{
    const hash=window.location.hash;
    if(!hash.startsWith('#activate-leave='))return null;
    const token=hash.substring('#activate-leave='.length);
    window.history.replaceState(null,'',window.location.pathname+window.location.search);
    return token || null;
  });
  // The link in the sign-up confirmation email.
  const [signupToken,setSignupToken] = useState<string | null>(()=>{
    const hash=window.location.hash;
    if(!hash.startsWith('#verify-signup='))return null;
    const token=hash.substring('#verify-signup='.length);
    window.history.replaceState(null,'',window.location.pathname+window.location.search);
    return token || null;
  });
  const [resetToken, setResetToken] = useState<string | null>(() => {
    const hash = window.location.hash;
    if (hash.startsWith('#reset-password=')) {
      const token = hash.substring('#reset-password='.length);
      if (token) {
        window.location.hash = '';
        return token;
      }
    }
    return null;
  });

  const [searchParams, setSearchParams] = useSearchParams();

  useEffect(() => {
    window.handleAuthExpired = () => {
      // A wrong password also answers 401; only a signed-in session can expire.
      if (!isAuthenticated) return;
      logout();
      // ?session=expired tells Login to say why the user is back there, and
      // keeps the path so they return to the same page after signing in.
      setSearchParams((params) => {
        params.set('session', 'expired');
        return params;
      }, { replace: true });
    };

    return () => {
      delete window.handleAuthExpired;
    };
  }, [isAuthenticated, logout, setSearchParams]);

  // Drop the notice once they are back in, so a later sign-out does not repeat it.
  useEffect(() => {
    if (isAuthenticated && searchParams.has('session')) {
      setSearchParams((params) => {
        params.delete('session');
        return params;
      }, { replace: true });
    }
  }, [isAuthenticated, searchParams, setSearchParams]);

  const handleResetPasswordClose = () => setResetToken(null);

  const handleResetPasswordSuccess = () => {
    setResetToken(null);
    // Force a logout if they're logged in, so they can login with new password
    if (isAuthenticated) logout();
  };

  const resetModal = resetToken && (
    <ResetPasswordModal
      token={resetToken}
      onClose={handleResetPasswordClose}
      onSuccess={handleResetPasswordSuccess}
    />
  );

  // The participant portal has its own sign-in, whoever is signed in to the staff portal.
  if (window.location.pathname === '/my-fit-for-duty') {
    return <Suspense fallback={null}><ParticipantPortal /></Suspense>;
  }
  if(signupToken) return <SignupVerification token={signupToken} onDone={()=>setSignupToken(null)} />;
  if(activationToken) return <EmployeeActivation token={activationToken} onDone={()=>{setActivationToken(null);if(isAuthenticated)logout();}} />;

  if (isLoading) {
    return (
      <>
        <div className="min-h-screen flex items-center justify-center bg-gray-100">
          <div className="text-center">
            <div className="inline-block animate-spin rounded-full h-12 w-12 border-b-2 border-amber-500"></div>
            <p className="mt-4 text-gray-600">Loading...</p>
          </div>
        </div>
        {resetModal}
      </>
    );
  }

  if (!isAuthenticated) {
    return (
      <>
        <Login />
        {resetModal}
      </>
    );
  }

  return (
    <>
      {/* The server refuses everything else until the password is changed. */}
      {!requiresPasswordChange && (
        <Suspense fallback={SPINNER}>
          <AuthedRoutes />
        </Suspense>
      )}
      {resetModal}
      {requiresPasswordChange && (
        <ChangePasswordModal
          onClose={() => {
            // Forced password change cannot be dismissed; logout instead.
            logout();
          }}
          // The new session clears requiresPasswordChange, which closes this.
          onChanged={() => {}}
        />
      )}
    </>
  );
}

function App() {
  return (
    <BrowserRouter>
      <AuthProvider>
        <ToastProvider>
          <ConfirmProvider>
            <AppContent />
          </ConfirmProvider>
        </ToastProvider>
      </AuthProvider>
    </BrowserRouter>
  );
}

export default App;
