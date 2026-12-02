import { Navigate, Route, Routes } from 'react-router-dom';
import { useAuth } from '../contexts/useAuth';
import { useFitForDutyAccess } from '../features/public-health/format';
import { useAppSections } from '../components/appChrome';
import { Participants } from './PublicHealth/Participants';
import { Dashboard } from './PublicHealth/Dashboard';
import { ParticipantProfile } from './PublicHealth/ParticipantProfile';
import { Progress } from './PublicHealth/Progress';
import { Programmes } from './PublicHealth/Programmes';
import { ProgrammeDetail } from './PublicHealth/ProgrammeDetail';
import { Calendar } from './PublicHealth/Calendar';
import { Monitoring } from './PublicHealth/Monitoring';
import { CheckIn } from './PublicHealth/CheckIn';
import { SessionRegister } from './PublicHealth/SessionRegister';
import { PayPeriods } from './PublicHealth/PayPeriods';
import { SettingsPanel } from './PublicHealth/Settings';
import { Review } from './PublicHealth/Review';
import { Logins } from './PublicHealth/Logins';
import { Help } from './PublicHealth/Help';
import './PublicHealth/wellness.css';

type Tab = 'participants' | 'dashboard' | 'monitoring' | 'programmes' | 'calendar' | 'check-in' | 'progress' | 'periods' | 'settings' | 'review' | 'logins' | 'help';

/**
 * Fit for Duty — the allowance programme formerly labelled Wellness Program.
 * Only the name people see changed: the capability is still
 * `public_health_access` and the tables are still `public_health_*`, because
 * renaming those would be a migration with nothing to show for it.
 *
 * The officer (manage) runs everything. Attendance staff (assess) see
 * participants, programmes and progress, scan cards and keep session
 * registers, but not bank details, level changes, pay runs or settings.
 * Data entry (register) registers and updates participants. View only (view)
 * sees everything but settings and changes nothing. The logins administrator
 * (logins) keeps the programme's own logins.
 * Screening verifiers (verify) see participants and record their screening.
 * Everyone with a tab also has Help, showing what their access covers.
 */
export function PublicHealthApp() {
  const { user } = useAuth();
  // The server checks these capabilities, not the role.
  const { isManager, canTakeAttendance, canRegister, canVerify, seesPay, seesProgramme, canManageLogins } = useFitForDutyAccess();
  const isReviewer = user?.permissions?.public_health_review === true;

  const tabs: { id: Tab; label: string; show: boolean }[] = [
    { id: 'participants', label: 'Participants', show: seesProgramme || canRegister || canVerify },
    { id: 'dashboard', label: 'Dashboard', show: seesProgramme },
    { id: 'monitoring', label: 'Monitoring', show: seesProgramme },
    { id: 'programmes', label: 'Programmes', show: seesProgramme },
    { id: 'calendar', label: 'Calendar', show: seesProgramme },
    { id: 'check-in', label: 'Check-in', show: canTakeAttendance },
    { id: 'progress', label: 'Progress', show: seesProgramme },
    { id: 'periods', label: 'Pay runs', show: seesPay },
    { id: 'settings', label: 'Settings', show: isManager },
    { id: 'review', label: 'Review', show: isReviewer },
    { id: 'logins', label: 'Logins', show: canManageLogins },
  ];
  const working = tabs.filter((tab) => tab.show);
  const visible = working.length ? [...working, { id: 'help' as const, label: 'Help', show: true }] : working;
  useAppSections(visible.map((tab) => ({ to: `/fit-for-duty/${tab.id}`, label: tab.label })));

  const fallback = working[0]?.id;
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
        {has('monitoring') && <Route path="monitoring" element={<Monitoring />} />}
        {has('participants') && <Route path="participants" element={<Participants />} />}
        {has('participants') && <Route path="participants/:id" element={<ParticipantProfile />} />}
        {has('programmes') && <Route path="programmes" element={<Programmes />} />}
        {has('programmes') && <Route path="programmes/:id" element={<ProgrammeDetail />} />}
        {has('calendar') && <Route path="calendar" element={<Calendar />} />}
        {has('check-in') && <Route path="check-in" element={<CheckIn />} />}
        {has('check-in') && <Route path="sessions/:id" element={<SessionRegister />} />}
        {has('progress') && <Route path="progress" element={<Progress />} />}
        {has('periods') && <Route path="periods" element={<PayPeriods />} />}
        {has('settings') && <Route path="settings" element={<SettingsPanel />} />}
        {has('review') && <Route path="review" element={<Review />} />}
        {has('logins') && <Route path="logins" element={<Logins />} />}
        {has('help') && <Route path="help" element={<Help />} />}
        <Route path="*" element={<Navigate to={`/fit-for-duty/${fallback}`} replace />} />
      </Routes>
    </div>
  );
}
