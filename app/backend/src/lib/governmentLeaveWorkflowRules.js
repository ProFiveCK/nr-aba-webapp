import {dayNumber,isoDay,units,decimal} from './governmentLeaveRules.js';

function scheduled(context,date) {
  const calendar=context.calendars.find(c=>c.effective_from<=date&&c.effective_to>=date);
  const basis=context.bases.filter(b=>b.effective_from<=date).at(-1);
  const period=context.periods.find(p=>p.start_date<=date&&(!p.end_date||p.end_date>=date));
  if(!basis||!period) return null;
  if(calendar?.holidays.some(h=>h.date===date)) return false;
  if(basis.schedule_mode==='roster') {
    const roster=context.rosters.find(r=>r.day===date);
    return roster?units(roster.policy_days)>0n:null;
  }
  const pattern=context.patterns.find(p=>p.id===period.work_pattern_id);
  if(!pattern||!context.pattern_approvals.some(a=>a.work_pattern_id===pattern.id))return null;
  return pattern.working_weekdays.includes(new Date(`${date}T00:00:00Z`).getUTCDay()||7);
}

// This conservative definition must be explicitly accepted in the cohort configuration.
export function separatedMedicalDates(context,left,right) {
  const a=dayNumber(left),b=dayNumber(right);
  if(b<=a+1)return false;
  for(let n=a+1;n<b&&n<=a+370;n++) {
    const work=scheduled(context,isoDay(n));
    if(work===null)return null;
    if(work)return true;
  }
  return b-a>370?null:false;
}

export function singleMedicalShiftCharge(context,date,charge){
 const basis=context.bases.filter(b=>b.effective_from<=date).at(-1);
 if(basis?.schedule_mode!=='roster')return units(charge)===1000000n;
 const roster=context.rosters.find(r=>r.day===date);
 return !!roster&&Number(roster.paid_hours)>0&&units(roster.policy_days)>0n&&units(roster.policy_days)<=2000000n&&units(charge)===units(roster.policy_days);
}

const day=date=>date.split('-').reverse().join('/');
const dates=r=>r.start_date===r.end_date?day(r.start_date):`${day(r.start_date)} to ${day(r.end_date)}`;

// input.medical_override: Central HR allowed sick leave next to other sick leave.
export function medicalAssessment(context,config,input,result,history=[]) {
  if(input.code!=='medical')return {issues:[],exemptions_used:0};
  const issues=[];
  if(!['certificate','exemption'].includes(input.medical_mode))issues.push('Choose with MC or without MC.');
  const account=context.entitlements.find(e=>e.id===result.allocations[0]?.entitlement_id);
  if(account?.opening_id&&config.medical_period_start!==account.period_start)issues.push('HR must enter this service year\'s earlier sick leave before sick leave can be applied.');
  const baseline=config.medical_period_start===account?.period_start?config.medical_history:[];
  const records=[...baseline,...history];
  const exemption=input.medical_mode==='exemption';
  const used=records.filter(r=>r.uncertified&&r.period_start===account?.period_start).length;
  const policy=context.policies.find(p=>p.id===result.segments[0]?.policy_version_id);
  const limit=policy?.rules.medical_uncertified_occasions??0;
  const shiftRule=config.medical_rule==='single_verified_shift_nonadjacent_scheduled_days';
  const hourly=input.duration_unit==='hours'&&result.requested_hours>0&&result.requested_hours<=result.segments[0]?.scheduled_hours&&units(result.charge)>0n;
  const validCharge=hourly?true:shiftRule?singleMedicalShiftCharge(context,input.start_date,result.charge):units(result.charge)===1000000n;
  if(exemption&&(input.start_date!==input.end_date||!validCharge||result.allocations.length!==1))issues.push(shiftRule?'Sick leave without an MC is for one rostered shift only. Choose with MC for longer.':'Sick leave without an MC is for one day only. Choose with MC for longer.');
  if(exemption&&used>=limit)issues.push(limit?`All ${limit} sick days without an MC for this service year are used. Choose with MC.`:'Sick leave without an MC is not allowed. Choose with MC.');
  for(const record of records) {
    if(!(exemption||record.uncertified))continue;
    if(input.start_date<=record.end_date&&input.end_date>=record.start_date) {issues.push(`These dates overlap sick leave already recorded (${dates(record)}).`);continue;}
    if(input.medical_override===true)continue;
    const left=input.end_date<record.start_date?input.end_date:record.end_date;
    const right=input.end_date<record.start_date?record.start_date:input.start_date;
    const separated=separatedMedicalDates(context,left,right);
    if(separated===null)issues.push(`The work days between these dates and sick leave on ${dates(record)} are not set up. Ask HR to allow it.`);
    else if(!separated)issues.push(exemption?`Sick leave without an MC can't be next to other sick leave (${dates(record)}). Choose with MC or annual leave, or ask HR to allow it.`:`This is next to sick leave without an MC (${dates(record)}). Sick days in a row all need an MC, or ask HR to allow it.`);
  }
  return {issues:[...new Set(issues)],exemptions_used:used};
}

export function fortnightAmount(annualQuantum,index,creditedDays) {
  if(!Number.isInteger(index)||index<0||!Number.isInteger(creditedDays)||creditedDays<0||creditedDays>14)throw new Error('Invalid approved fortnight calculation.');
  const quantum=units(annualQuantum),i=BigInt(index%26);
  const full=quantum*(i+1n)/26n-quantum*i/26n;
  return decimal(full*BigInt(creditedDays)/14n);
}
