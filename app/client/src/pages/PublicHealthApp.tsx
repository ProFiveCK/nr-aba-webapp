import { Navigate, Route, Routes } from 'react-router-dom';
import { useAuth } from '../contexts/useAuth';
import { useAppSections } from '../components/appChrome';
import { Participants } from './PublicHealth/Participants';
import { Dashboard } from './PublicHealth/Dashboard';
import { ParticipantProfile } from './PublicHealth/ParticipantProfile';
import { Progress } from './PublicHealth/Progress';
import { Programmes } from './PublicHealth/Programmes';
import { ProgrammeDetail } from './PublicHealth/ProgrammeDetail';
import { CheckIn } from './PublicHealth/CheckIn';
import { SessionRegister } from './PublicHealth/SessionRegister';
import { PayPeriods } from './PublicHealth/PayPeriods';
import { SettingsPanel } from './PublicHealth/Settings';
import { Review } from './PublicHealth/Review';
import './PublicHealth/wellness.css';

type Tab = 'participants' | 'dashboard' | 'programmes' | 'check-in' | 'progress' | 'periods' | 'settings' | 'review';

/**
 * Fit for Duty — the allowance programme formerly labelled Wellness Program.
 * Only the name people see changed: the capability is still
 * `public_health_access` and the tables are still `public_health_*`, because
 * renaming those would be a migration with nothing to show for it.
 *
 * The officer (manage) runs everything. Attendance staff (assess) see
 * participants, programmes and progress, scan cards and keep session
 * registers, but not bank details, level changes, pay runs or settings.
 * Screening verifiers (verify) see participants and record their screening.
 */
export function PublicHealthApp() {
  const { user } = useAuth();
  // The server checks these capabilities, not the role.
  const isManager = user?.permissions?.public_health_manage === true;
  const isStaff = user?.permissions?.public_health_assess === true;
  const isReviewer = user?.permissions?.public_health_review === true;
  const isVerifier = user?.permissions?.public_health_verify === true;
  const attendance = isManager || isStaff;

  const tabs: { id: Tab; label: string; show: boolean }[] = [
    { id: 'participants', label: 'Participants', show: attendance || isVerifier },
    { id: 'dashboard', label: 'Dashboard', show: attendance },
    { id: 'programmes', label: 'Programmes', show: attendance },
    { id: 'check-in', label: 'Check-in', show: attendance },
    { id: 'progress', label: 'Progress', show: attendance },
    { id: 'periods', label: 'Pay runs', show: isManager },
    { id: 'settings', label: 'Settings', show: isManager },
    { id: 'review', label: 'Review', show: isReviewer },
  ];
  const visible = tabs.filter((tab) => tab.show);
  useAppSections(visible.map((tab) => ({ to: `/fit-for-duty/${tab.id}`, label: tab.label })));

  const fallback = visible[0]?.id;
  if (!fallback) {
    return (
      <div className="rounded-2xl border border-amber-200 bg-amber-50 p-6 text-amber-900">
        <h2 className="text-xl font-semibold">Fit for Duty access required</h2>
        <p className="mt-2 text-sm text-amber-800">No Fit for Duty functions are enabled for your account.</p>
      </div>
    );
  }
  const has = (id: Tab) => visible.some((tab) => tab.id === id);

  return (
    <div className="wellness">
      <Routes>
        {/* Absolute: a relative target under the catch-all resolves beneath the bad address and loops. */}
        <Route index element={<Navigate to={`/fit-for-duty/${fallback}`} replace />} />
        {has('dashboard') && <Route path="dashboard" element={<Dashboard />} />}
        {has('participants') && <Route path="participants" element={<Participants />} />}
        {has('participants') && <Route path="participants/:id" element={<ParticipantProfile />} />}
        {has('programmes') && <Route path="programmes" element={<Programmes />} />}
        {has('programmes') && <Route path="programmes/:id" element={<ProgrammeDetail />} />}
        {has('check-in') && <Route path="check-in" element={<CheckIn />} />}
        {has('check-in') && <Route path="sessions/:id" element={<SessionRegister />} />}
        {has('progress') && <Route path="progress" element={<Progress />} />}
        {has('periods') && <Route path="periods" element={<PayPeriods />} />}
        {has('settings') && <Route path="settings" element={<SettingsPanel />} />}
        {has('review') && <Route path="review" element={<Review />} />}
        <Route path="*" element={<Navigate to={`/fit-for-duty/${fallback}`} replace />} />
      </Routes>
    </div>
  );
}
