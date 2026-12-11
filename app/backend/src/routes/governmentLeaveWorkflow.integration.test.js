import {describe,test,before,after,beforeEach} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {writeFile} from 'node:fs/promises';
import {connectTestDatabase,resetLeaveTables,skipWithoutDatabase,grantAccess,nominateApprover} from '../test-support/database.js';
import {DEFAULT_RULES} from '../lib/governmentLeaveRules.js';

// Only a local, deliberately unreachable SMTP server; notification tests
// capture sends through an injected delivery function below.
process.env.SMTP_HOST='127.0.0.1';
process.env.SMTP_PORT='1';

describe('government common leave workflow and reviewed jobs',{skip:skipWithoutDatabase},()=>{
 let pool,w,l,jobs,routes,auth,server,base,hr,certifier,owner,employee,department,division,officers,policy;
 const reason='Synthetic verified authority and evidence for local tests.';
 const user=row=>({...row,permissions:row.permissions});
 before(async()=>{
   pool=await connectTestDatabase();routes=await import('../services/governmentLeaveApprovalRoutes.js');w=await import('../services/governmentLeaveWorkflow.js');l=await import('../services/governmentLeave.js');jobs=await import('../services/governmentLeaveJobs.js');auth=await import('../services/authService.js');
   const express=(await import('express')).default,errors=await import('../middleware/errors.js');errors.enableAsyncErrors();const app=express();app.use(express.json());app.use('/api/hr',(await import('./hr.js')).default);app.use(errors.notFoundHandler);app.use(errors.errorHandler);server=await new Promise(resolve=>{const running=app.listen(0,'127.0.0.1',()=>resolve(running));});base=`http://127.0.0.1:${server.address().port}`;
 });
 after(async()=>{if(server)await new Promise(resolve=>server.close(resolve));await pool?.end();});
 async function account(permissions,type='staff'){const row=(await pool.query("INSERT INTO reviewers(email,display_name,role,password_hash,permissions,account_type) VALUES($1,'Synthetic workflow actor','user','x',$2,$3) RETURNING *",[`${randomUUID()}@example.test`,permissions,type])).rows[0];await grantAccess(pool,row.id,permissions);return row;}
 async function opening(code,amount){const o=await l.prepareOpening(pool,{user:user(hr),actor:hr,employeeId:employee.id,data:{code,amount,policy_version_id:policy.id,period_start:'2026-01-01',period_end:'2026-12-31',as_of:'2026-10-01',source_reference:'Synthetic reviewed HR register',payroll_reference:'Synthetic Salary Unit reconciliation',reason}});await l.certifyOpening(pool,{user:user(certifier),actor:certifier,id:o.id,reason});}
 async function configure(codes=['recreation','medical','special'],history=[]){return w.saveLeaveTypes(pool,{user:user(hr),actor:hr,employeeId:employee.id,data:{enabled_codes:codes,medical_history:history}});}
 const application=(code='recreation',start='2026-11-02',end=start)=>({request_id:randomUUID(),code,start_date:start,end_date:end,reason,medical_mode:code==='medical'?'exemption':'not_applicable'});
 async function submit(data=application(),documents=[]){return w.submitRequest(pool,{user:user(owner),actor:owner,employeeId:employee.id,data,documents});}
 async function decide(id,changes={},actor=null){const view=await w.requestView(pool,user(hr),id),stage=view.stages[view.stage_index];const by=actor||officers[stage.level].account;return w.decideRequest(pool,{user:user(by),actor:by,id,data:{stage_id:stage.id,binding_id:stage.binding?.id||randomUUID(),event_key:randomUUID(),decision:'approved',note:reason,evidence_reviewed:true,certificate_reviewed:true,justification_accepted:true,source_reference:'Synthetic registered-practitioner and HR verified source',covers_start:'2026-01-01',covers_end:'2026-12-31',...changes}});}
 async function grant(id){let result;for(let i=0;i<5;i++){const r=await w.getRequest(pool,id);if(r.status!=='pending')return r;result=await decide(id);}return result;}
 async function call(path,data,by=owner,method=data?'POST':'GET'){const session=await auth.createSession(by.id),token=auth.buildTokenPayload(by,session.tokenId,session.expiresAt);const response=await fetch(base+'/api/hr/government/workflow'+path,{method,headers:{Authorization:`Bearer ${token}`,'Content-Type':'application/json'},body:data?JSON.stringify(data):undefined});return {status:response.status,body:response.headers.get('content-type')?.includes('json')?await response.json():await response.arrayBuffer(),cache:response.headers.get('cache-control')};}
 // These dated fixtures exercise workflow, routing and accounting. Notice is
 // tested explicitly below and in the rules suite, rather than depending on
 // how far away November 2026 happens to be when the suite is executed.
 beforeEach(async()=>{
  await resetLeaveTables(pool);await pool.query('TRUNCATE hr_gov_policy_versions,hr_gov_calendars,hr_gov_pattern_approvals CASCADE');
  hr=await account({hr_admin:true,hr_access:true});certifier=await account({hr_admin:true,hr_access:true});owner=await account({hr_access:true,hr_leave_apply:true},'employee');
  department=(await pool.query("INSERT INTO hr_departments(name) VALUES('Synthetic Government Workflow') RETURNING *")).rows[0];division=(await pool.query("INSERT INTO hr_divisions(name,department_id) VALUES('Synthetic Division',$1) RETURNING *",[department.id])).rows[0];
  employee=(await pool.query("INSERT INTO hr_employees(display_name,reviewer_id,department_id,division_id,department_code,division_code,leave_policy_regime) VALUES('Synthetic Government Applicant',$1,$2,$3,'Synthetic Government Workflow','Synthetic Division','government') RETURNING *",[owner.id,department.id,division.id])).rows[0];
  const pattern=(await pool.query("INSERT INTO hr_work_patterns(name,working_weekdays,hours_per_day) VALUES($1,ARRAY[1,2,3,4,5],7) RETURNING *",[`Synthetic Workflow Pattern ${randomUUID()}`])).rows[0];
  await pool.query("INSERT INTO hr_employee_service_periods(employee_id,start_date,employment_category,counts_for_service,work_pattern_id,reason) VALUES($1,'2026-01-01','permanent',TRUE,$2,$3)",[employee.id,pattern.id,reason]);
  await l.addFoundationRecord(pool,{user:user(hr),actor:hr,kind:'pattern',data:{work_pattern_id:pattern.id,source_reference:'Synthetic one policy day per standard scheduled day',reason}});
  await l.addFoundationRecord(pool,{user:user(hr),actor:hr,employeeId:employee.id,kind:'basis',data:{effective_from:'2026-01-01',continuity_start:'2026-01-01',anniversary_method:'calendar',leap_day_method:'feb28',schedule_mode:'weekly',source_reference:'Synthetic signed continuous service',reason}});
  policy=await l.createPolicy(pool,{user:user(hr),actor:hr,data:{label:'Synthetic common workflow policy',effective_from:'2026-01-01',effective_to:'2027-12-31',rules:{...DEFAULT_RULES,recreation_notice_days:0},source_reference:'Synthetic typed policy authority',reason}});await l.publishPolicy(pool,{user:user(hr),actor:hr,id:policy.id,reason});
  await l.createCalendar(pool,{user:user(hr),actor:hr,data:{label:'Synthetic workflow calendar',effective_from:'2026-01-01',effective_to:'2027-12-31',holidays:[],source_reference:'Synthetic holiday Gazette reference',reason}});
  for(const [code,amount] of [['recreation','20'],['medical','10'],['special','3']])await opening(code,amount);
  officers={};
  for(const level of w.routeLevels('recreation')){
    const accountRow=level==='hr_verifier'?certifier:await account({hr_access:true,hr_leave_approve:true});
    const staff=(await pool.query("INSERT INTO hr_employees(display_name,reviewer_id,department_id,division_id) VALUES($1,$2,$3,$4) RETURNING *",[`Synthetic ${level}`,accountRow.id,department.id,division.id])).rows[0];officers[level]={account:accountRow,employee:staff};
    if(['division','department','chief_secretary'].includes(level))await pool.query("INSERT INTO hr_approval_assignments(level,department_id,division_id,approver_employee_id,effective_from,reason) VALUES($1,$2,$3,$4,'2026-01-01',$5)",[level,level==='chief_secretary'?null:department.id,level==='division'?division.id:null,staff.id,reason]);
    else await w.assignConsentOffice(pool,{user:user(hr),actor:hr,data:{level,department_id:level==='relevant_secretary'?department.id:null,approver_employee_id:staff.id,effective_from:'2026-01-01',source_reference:'Synthetic statutory office appointment',reason}});
  }
  await configure();
 });
 async function customRoute(stages=[{level:'department',label:'Treasury Head of Department'}],departmentId=department.id,expected=null){return routes.publishApprovalRoute(pool,{user:user(hr),actor:hr,data:{department_id:departmentId,expected_latest_id:expected,stages,source_reference:'Synthetic authorised Treasury route',reason}});}
 async function evidence(id,by=hr,changes={}){return w.verifyRequestEvidence(pool,{user:user(by),actor:by,id,data:{reason,evidence_reviewed:true,certificate_reviewed:true,justification_accepted:true,source_reference:'Synthetic independently verified personnel evidence',covers_start:'2026-01-01',covers_end:'2026-12-31',...changes}});}
 async function treasuryHierarchy({move=true}={}){
  const hierarchy=await import('../services/organisationHierarchy.js'),directory=await import('../services/employeeDirectory.js');
  const child=await hierarchy.createOrganisationDivision(pool,{departmentId:department.id,name:'Financial Systems',parentDivisionId:division.id,actor:hr});
  const sibling=await hierarchy.createOrganisationDivision(pool,{departmentId:department.id,name:'Accounting',parentDivisionId:division.id,actor:hr});
  const leafAccount=await account({hr_access:true,hr_leave_approve:true});
  const leaf=(await pool.query("INSERT INTO hr_employees(display_name,reviewer_id,department_id,division_id) VALUES('Synthetic Financial Systems officer',$1,$2,$3) RETURNING *",[leafAccount.id,department.id,child.id])).rows[0];
  await directory.assignLeaveApprover(pool,{assignment:{level:'division',department_id:department.id,division_id:child.id,approver_employee_id:leaf.id,effective_from:'2026-01-01'},actor:hr,reason});
  await directory.assignLeaveApprover(pool,{assignment:{level:'parent_division',department_id:department.id,division_id:division.id,approver_employee_id:officers.division.employee.id,effective_from:'2026-01-01'},actor:hr,reason});
  officers.parent_division=officers.division;
  if(move)await pool.query('UPDATE hr_employees SET division_id=$2,division_code=$3 WHERE id=$1',[employee.id,child.id,child.name]);
  return {child,sibling,leafAccount};
 }
 async function notificationQueue(id){return(await pool.query('SELECT * FROM hr_gov_notifications WHERE request_id=$1 ORDER BY created_at,id',[id])).rows;}
 async function notificationDelivery(options={}){
  const notifications=await import('../services/governmentLeaveNotifications.js');
  const messages=[];
  const result=await notifications.deliverLeaveNotifications(pool,{deliver:async message=>{messages.push(message);return {accepted:[message.to],messageId:message.messageId};},...options});
  return {result,messages};
 }
 test('HTTP submission uses the server date and cannot forge the Recreation notice period',async()=>{
  const successor=await l.createPolicy(pool,{user:user(hr),actor:hr,data:{label:'Synthetic fourteen-day notice policy',effective_from:w.today(),effective_to:'2027-12-31',rules:DEFAULT_RULES,source_reference:reason,supersedes_policy_id:policy.id,authority_reference:reason,reason}});
  await l.publishPolicy(pool,{user:user(certifier),actor:certifier,id:successor.id,reason,expected_revision:1});await configure();
  const day=new Date(`${w.today()}T12:00:00Z`);day.setUTCDate(day.getUTCDate()+1);while([0,6].includes(day.getUTCDay()))day.setUTCDate(day.getUTCDate()+1);
  const input={...application('recreation',day.toISOString().slice(0,10)),notice_date:'2000-01-01'};
  // The server's own date is used, so a forged notice_date cannot hide short notice.
  const preview=await call('/preview',input);assert.equal(preview.status,200);
  assert.equal(preview.body.eligible_for_preview,true);assert.equal(preview.body.issues.length,0);
  assert.ok(preview.body.warnings.some(warning=>warning.includes('14 calendar')));assert.equal(preview.body.short_notice.required_days,14);
  // Short notice is a warning only: the application and its approval both go through, and the decision records it.
  const result=await call('/requests',input);assert.equal(result.status,201);
  assert.equal((await w.requestView(pool,user(hr),result.body.id)).short_notice.required_days,14);
  await decide(result.body.id,{certification_confirmed:true});
  assert.equal((await pool.query("SELECT after->'short_notice'->>'required_days' AS days FROM audit_log WHERE entity_id=$1 AND action='hr.gov.stage.decided'",[result.body.id])).rows[0].days,'14');
  assert.equal((await w.getRequest(pool,result.body.id)).status,'approved');
 });
 test('annual leave needs no written reason, but Special leave still needs its justification',async()=>{
  const {reason:_unused,...plain}=application('recreation','2026-11-02');
  const ok=await call('/requests',plain);assert.equal(ok.status,201);
  assert.equal((await w.getRequest(pool,ok.body.id)).reason,'Not stated');
  const {reason:_ignored,...special}=application('special','2026-11-09');
  const refused=await call('/requests',special);assert.equal(refused.status,400);
  assert.equal((await call('/requests',application('special','2026-11-09'))).status,201);
 });
 test('leave runs Friday to Monday for two days, but cannot start or end on a weekend',async()=>{
  const friToMon=await call('/preview',application('recreation','2026-11-06','2026-11-09'));
  assert.equal(friToMon.body.eligible_for_preview,true,friToMon.body.issues.join(' '));assert.equal(friToMon.body.charge,'2.000000');
  const fromSaturday=await call('/preview',application('recreation','2026-11-07','2026-11-09'));
  assert.equal(fromSaturday.body.eligible_for_preview,false);assert.match(fromSaturday.body.issues.join(' '),/Saturday 07\/11\/2026: it is not one of your working days/);
  const toSunday=await call('/requests',application('recreation','2026-11-06','2026-11-08'));
  assert.equal(toSunday.status,409);assert.match(toSunday.body.message,/Sunday 08\/11\/2026/);
  const holidays=await call('/holidays');assert.equal(holidays.status,200);assert.deepEqual(holidays.body,[]);
 });
 test('publishing or replacing a calendar blocks a pending application only when a holiday changes its charge',async()=>{
  const replace=async holidays=>{const current=(await l.loadContext(pool,employee.id)).calendars[0];return l.createCalendar(pool,{user:user(hr),actor:hr,data:{label:'Synthetic workflow calendar corrected',effective_from:current.effective_from,effective_to:current.effective_to,supersedes_id:current.id,holidays,source_reference:'Synthetic holiday Gazette successor',reason}});};
  const elsewhere=await submit(application('recreation','2026-11-02'));await replace([{date:'2026-12-25',name:'Christmas Day'}]);
  assert.equal((await grant(elsewhere.id)).status,'approved');
  const declared=await submit(application('recreation','2026-11-03','2026-11-04'));await replace([{date:'2026-11-03',name:'Declared holiday'},{date:'2026-12-25',name:'Christmas Day'}]);
  await assert.rejects(grant(declared.id),/The calculation changed/);
  await pool.query('TRUNCATE hr_gov_calendars CASCADE');const beforeFirst=await submit(application('recreation','2026-11-05'));
  await l.createCalendar(pool,{user:user(hr),actor:hr,data:{label:'Synthetic first calendar',effective_from:'2026-10-29',effective_to:'2027-12-31',holidays:[{date:'2026-12-25',name:'Christmas Day'}],source_reference:'Synthetic holiday Gazette reference',reason}});
  assert.equal((await grant(beforeFirst.id)).status,'approved');
 });
 test('an application nobody can approve is refused at once, naming the stage, and holds no balance',async()=>{
  await customRoute([{level:'parent_division',label:'Treasury unit approver'}]);
  const before=(await pool.query('SELECT count(*)::int AS n FROM hr_gov_requests')).rows[0].n;
  const refused=await call('/requests',application('recreation','2026-11-03'));
  assert.equal(refused.status,409);assert.match(refused.body.message,/Treasury unit approver.*missing officeholder/);
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM hr_gov_requests')).rows[0].n,before);
 });
 test('the approvals queue can show only what is waiting on the signed-in officer',async()=>{
  const r=await submit(application('recreation','2026-11-04'));
  const everything=await call('/requests?mode=queue',null,hr);assert.equal(everything.status,200);
  assert.ok(everything.body.requests.some(x=>x.id===r.id),'HR sees it through its scope');
  const hrWaiting=await call('/requests?mode=queue&assigned=true',null,hr);assert.equal(hrWaiting.body.requests.some(x=>x.id===r.id),false);
  const mine=await call('/requests?mode=queue&assigned=true',null,officers.division.account);
  assert.deepEqual(mine.body.requests.map(x=>x.id),[r.id]);
 });
 test('re-confirming the current approver needs no paperwork; a substitute still needs an authority reference',async()=>{
  const r=await submit(application('recreation','2026-11-05'));
  const stage=(await w.requestView(pool,user(hr),r.id)).stages[0];
  assert.equal((await call(`/requests/${r.id}/stages/${stage.id}/rebind`,{},hr)).status,200);
  const delegated=await call(`/requests/${r.id}/stages/${stage.id}/rebind`,{substitute_employee_id:officers.department.employee.id,reason},hr);
  assert.equal(delegated.status,400);assert.match(delegated.body.message,/authority reference/);
 });
 test('a delegation moves waiting applications to the delegate between its dates and back when removed',async()=>{
  const directory=await import('../services/employeeDirectory.js');
  const waiting=await submit(application('recreation','2026-11-04'));
  const delegateAccount=await account({hr_access:true});
  const delegate=(await pool.query("INSERT INTO hr_employees(display_name,reviewer_id,department_id,division_id) VALUES('Synthetic delegate',$1,$2,$3) RETURNING *",[delegateAccount.id,department.id,division.id])).rows[0];
  const assignment=(await pool.query("SELECT id FROM hr_approval_assignments WHERE level='division'")).rows[0];
  const tomorrow=new Date(Date.parse(`${w.today()}T00:00:00Z`)+86400000).toISOString().slice(0,10);
  const approverOf=async id=>(await w.requestView(pool,user(hr),id)).stages.map(s=>s.binding.approver_employee_id);
  // A delegation that starts tomorrow changes nothing today.
  const later=await directory.delegateApprovalAssignment(pool,{assignmentId:assignment.id,delegation:{delegate_employee_id:delegate.id,start_date:tomorrow,end_date:tomorrow},actor:hr,reason});
  assert.equal((await approverOf(waiting.id))[0],officers.division.employee.id);
  await assert.rejects(directory.delegateApprovalAssignment(pool,{assignmentId:assignment.id,delegation:{delegate_employee_id:delegate.id,start_date:w.today(),end_date:tomorrow},actor:hr,reason}),/already delegated/);
  await directory.cancelApprovalDelegation(pool,{delegationId:later.id,actor:hr});
  const now=await directory.delegateApprovalAssignment(pool,{assignmentId:assignment.id,delegation:{delegate_employee_id:delegate.id,start_date:w.today(),end_date:tomorrow},actor:hr,reason});
  const [first,second]=await approverOf(waiting.id);
  assert.equal(first,delegate.id);assert.equal(second,officers.department.employee.id,'other offices stay as they are');
  assert.deepEqual((await call('/requests?mode=queue&assigned=true',null,delegateAccount)).body.requests.map(x=>x.id),[waiting.id]);
  assert.ok((await notificationQueue(waiting.id)).some(n=>n.recipient_id===delegateAccount.id),'the delegate is emailed');
  const submittedDuring=await submit(application('recreation','2026-11-05'));
  assert.equal((await approverOf(submittedDuring.id))[0],delegate.id);
  await decide(waiting.id,{},delegateAccount);
  assert.equal((await w.getRequest(pool,waiting.id)).stage_index,1);
  await directory.cancelApprovalDelegation(pool,{delegationId:now.id,actor:hr});
  assert.equal((await approverOf(submittedDuring.id))[0],officers.division.employee.id,'removing it returns waiting applications');
  assert.equal((await w.requestView(pool,user(hr),waiting.id)).stages[0].binding.approver_employee_id,delegate.id,'a decided step keeps who decided it');
 });
 test('submission queues only the current assigned approver and SMTP acceptance is recorded once',async()=>{
  const data=application(),r=await submit(data);await submit(data);
  const queued=await notificationQueue(r.id);assert.equal(queued.length,1);
  assert.equal(queued[0].recipient_id,officers.division.account.id);
  const {messages,result}=await notificationDelivery();assert.equal(result.sent,1);
  assert.equal(messages[0].to,officers.division.account.email);
  assert.match(messages[0].text,/leave\/approvals/);assert.ok(!messages[0].text.includes(reason));
  const [sent]=await notificationQueue(r.id);assert.equal(sent.status,'sent');assert.ok(sent.sent_at);assert.equal(sent.recipient_email,messages[0].to);
  assert.equal((await notificationDelivery()).messages.length,0);
  assert.equal((await call(`/requests/${r.id}/notifications`,null,owner)).status,403);
  assert.equal((await call(`/requests/${r.id}/notifications`,null,hr)).body.notifications[0].status,'sent');
 });
 test('each intermediate approval notifies the next officer once without emailing the acting approver',async()=>{
  const r=await submit();await notificationDelivery();
  const view=await w.requestView(pool,user(hr),r.id),stage=view.stages[0];
  const data={stage_id:stage.id,binding_id:stage.binding.id,event_key:randomUUID(),decision:'approved',note:reason};
  const args={user:user(officers.division.account),actor:officers.division.account,id:r.id,data};
  await w.decideRequest(pool,args);await w.decideRequest(pool,args);
  const {messages,result}=await notificationDelivery();assert.equal(result.sent,1);
  assert.deepEqual(messages.map(m=>m.to),[officers.department.account.email]);
  assert.match(messages[0].subject,/Leave approval needed/);
  assert.equal((await notificationQueue(r.id)).length,2);
 });
 test('final approval emails the applicant without sending the deciding approver a duplicate confirmation',async()=>{
  await customRoute();const r=await submit();await notificationDelivery();await decide(r.id);
  const {messages,result}=await notificationDelivery();assert.equal(result.sent,1);
  assert.deepEqual(messages.map(m=>m.to),[owner.email]);
  assert.ok(messages.every(m=>m.subject.includes('Leave approved')));
  assert.match(messages.find(m=>m.to===owner.email).text,/leave\/my-leave/);
 });
 test('rejection emails the applicant without emailing the deciding approver or a later stage',async()=>{
  const r=await submit();await notificationDelivery();await decide(r.id,{decision:'rejected'});
  const {messages}=await notificationDelivery();assert.equal(messages.length,1);
  assert.deepEqual(messages.map(m=>m.to),[owner.email]);
  assert.ok(messages.every(m=>m.subject.includes('Leave rejected')));
 });
 test('final outcome reaches previous approvers after all stages complete',async()=>{
  const r=await submit();await grant(r.id);
  const {messages}=await notificationDelivery();
  const final=messages.filter(message=>message.subject.startsWith('Leave approved'));
  assert.deepEqual(new Set(final.map(message=>message.to)),new Set([owner.email,...Object.entries(officers).filter(([level])=>level!=='chief_secretary').map(([,officer])=>officer.account.email)]));
  assert.equal(messages.filter(message=>message.subject.startsWith('Leave decision recorded')).length,0);
  assert.ok(!messages.some(message=>message.subject.startsWith('Leave approval needed')));
 });
 test('already queued acting-approver receipts are skipped while the applicant still receives the final outcome',async()=>{
  await customRoute();const r=await submit();await notificationDelivery();
  const stage=(await w.requestView(pool,user(hr),r.id)).stages[0];
  await decide(r.id);
  await pool.query(`INSERT INTO hr_gov_notifications(event_key,request_id,kind,recipient_id,stage_id,binding_id,payload)
    VALUES($1,$2,'decision',$3,$4,$5,$6)`,[`retained-receipt:${randomUUID()}`,r.id,officers.department.account.id,stage.id,stage.binding.id,
    {decision:'approved',status:'approved',actor_id:officers.department.account.id,applicant_id:owner.id,label:stage.label}]);
  // A redundant receipt is skipped even if its old recipient can no longer receive mail.
  await pool.query("UPDATE reviewers SET email='' WHERE id=$1",[officers.department.account.id]);
  const {messages,result}=await notificationDelivery();
  assert.equal(result.sent,1);assert.equal(result.skipped,1);assert.deepEqual(messages.map(m=>m.to),[owner.email]);
  const receipt=(await notificationQueue(r.id)).find(n=>n.event_key.startsWith('retained-receipt:'));
  assert.equal(receipt.status,'skipped');assert.match(receipt.last_error,/acting approver/);
  assert.equal((await w.getRequest(pool,r.id)).status,'approved');
 });
 test('a rejection at a later stage still informs the applicant and earlier approver',async()=>{
  const r=await submit();await notificationDelivery();await decide(r.id);await notificationDelivery();
  await decide(r.id,{decision:'rejected'});
  const {messages}=await notificationDelivery();
  assert.deepEqual(new Set(messages.map(m=>m.to)),new Set([owner.email,officers.division.account.email]));
  assert.ok(messages.every(m=>m.subject.startsWith('Leave rejected')));
 });
 test('SMTP failures and nonacceptance retain a pending notification for retry without changing the application',async()=>{
  const r=await submit();
  let delivery=await notificationDelivery({deliver:async()=>{throw new Error('Synthetic SMTP unavailable');}});
  assert.equal(delivery.result.failed,1);let [row]=await notificationQueue(r.id);
  assert.equal(row.status,'pending');assert.equal(row.attempts,1);assert.match(row.last_error,/SMTP unavailable/);
  assert.equal((await w.getRequest(pool,r.id)).status,'pending');
  assert.equal((await notificationDelivery()).messages.length,0);
  await pool.query('UPDATE hr_gov_notifications SET next_attempt_at=NOW() WHERE request_id=$1',[r.id]);
  delivery=await notificationDelivery({deliver:async()=>({accepted:[],rejected:['recipient']})});assert.equal(delivery.result.failed,1);
  await pool.query('UPDATE hr_gov_notifications SET next_attempt_at=NOW() WHERE request_id=$1',[r.id]);
  assert.equal((await notificationDelivery()).result.sent,1);
  [row]=await notificationQueue(r.id);assert.equal(row.attempts,3);assert.equal(row.last_error,null);
 });
 test('testing mode preserves queued notifications until sending is enabled',async()=>{
  const r=await submit(),mail=await import('../services/mailService.js');
  try{
   await pool.query('UPDATE reviewer_settings SET testing_mode=TRUE WHERE id=TRUE');await mail.refreshTestingModeSetting();
   assert.equal((await notificationDelivery()).result.paused,true);assert.equal((await notificationQueue(r.id))[0].attempts,0);
  }finally{await pool.query('UPDATE reviewer_settings SET testing_mode=FALSE WHERE id=TRUE');await mail.refreshTestingModeSetting();}
  assert.equal((await notificationDelivery()).result.sent,1);
 });
 test('cancelled applications and replaced approvers do not receive stale approval requests',async()=>{
  const cancelled=await submit();await w.cancelRequest(pool,{user:user(owner),actor:owner,id:cancelled.id,reason});
  assert.equal((await notificationDelivery()).result.skipped,1);
  const r=await submit(),view=await w.requestView(pool,user(hr),r.id);
  await w.rebindStage(pool,{user:user(hr),actor:hr,id:r.id,stageId:view.stages[0].id,data:{substitute_employee_id:officers.department.employee.id,source_reference:'Synthetic authorised substitute notification',reason}});
  const delivery=await notificationDelivery();assert.equal(delivery.result.skipped,1);assert.equal(delivery.result.sent,1);
  assert.equal(delivery.messages[0].to,officers.department.account.email);
 });
 test('revoked approval authority suppresses an unsent approval request',async()=>{
  // Approval authority is the nomination in Leave settings; closing it withdraws it.
  const r=await submit();await pool.query("UPDATE hr_approval_assignments SET effective_to=(NOW() AT TIME ZONE 'Pacific/Nauru')::date-1 WHERE approver_employee_id=$1",[officers.division.employee.id]);
  const delivery=await notificationDelivery();assert.equal(delivery.messages.length,0);assert.equal(delivery.result.skipped,1);
  assert.match((await notificationQueue(r.id))[0].last_error,/office assignment changed/);
 });
 test('queue entries roll back with an application transaction and concurrent workers do not send twice',async()=>{
  const data=application(),client=await pool.connect();
  try{await client.query('BEGIN');await w.submitRequest(pool,{client,user:user(owner),actor:owner,employeeId:employee.id,data});await client.query('ROLLBACK');}
  finally{client.release();}
  assert.equal((await notificationQueue(data.request_id)).length,0);
  await submit(data);
  const notifications=await import('../services/governmentLeaveNotifications.js'),messages=[];
  const deliver=async message=>{messages.push(message);return {accepted:[message.to]};};
  await Promise.all([notifications.deliverLeaveNotifications(pool,{deliver}),notifications.deliverLeaveNotifications(pool,{deliver})]);
  assert.equal(messages.length,1);
 });
 test('unified approval records share status filters, ordering, pagination and direct PDF availability',async()=>{
  await customRoute();const first=await submit();await decide(first.id);
  const second=await submit(application('recreation','2026-11-03'));await decide(second.id);
  const type=(await pool.query("INSERT INTO hr_leave_types(name,default_days) VALUES($1,20) RETURNING id",[`Recorded Annual ${randomUUID()}`])).rows[0];
  await pool.query(`INSERT INTO hr_leave_applications(employee_id,leave_type_id,start_date,end_date,days,reason,status,reviewed_by,reviewed_at,applied_at)
    SELECT $1,$2,'2026-09-01','2026-09-02',2,'Recorded explanation','approved',$3,'2026-09-01','2026-08-01'::timestamp+n*interval '1 minute' FROM generate_series(1,56)n`,[employee.id,type.id,hr.id]);
  const path='/requests?mode=queue&include_recorded=true&status=approved';
  const page1=await call(path,null,hr),page2=await call(path+'&page=2',null,hr);
  assert.equal(page1.status,200);assert.equal(page1.body.total,58);assert.equal(page1.body.requests.length,50);assert.equal(page2.body.requests.length,8);
  const rows=[...page1.body.requests,...page2.body.requests];assert.equal(new Set(rows.map(r=>r.id)).size,58);
  assert.equal(rows[0].record_source,'workflow');assert.ok(rows.every(r=>r.status==='approved'&&r.can_pdf===true));
  const recorded=rows.find(r=>r.record_source==='recorded');assert.equal(recorded.recorded_application.reason,'Recorded explanation');
  // Recorded applications are frozen history: never decidable, no balance context.
  assert.equal(recorded.recorded_application.can_decide,false);
  assert.equal(recorded.recorded_application.balance_days,undefined);assert.equal(recorded.recorded_application.leave_entitled,undefined);
  assert.equal((await call('/requests?mode=queue&include_recorded=true&status=pending',null,hr)).body.total,0);
  assert.equal((await call('/requests?mode=queue&include_recorded=true&status=all',null,hr)).body.total,58);
  assert.equal((await call('/requests?mode=all&status=approved',null,hr)).body.total,2);
  assert.equal((await call('/requests?mode=mine&include_recorded=true&status=approved')).body.total,2);
  const byReference=await call(path+'&search='+recorded.id,null,hr);
  assert.equal(byReference.body.total,1);assert.equal(byReference.body.requests[0].id,recorded.id);
  assert.equal((await call(path+'&search='+first.id,null,hr)).body.requests[0].id,first.id);
  assert.equal((await call(path+'&search=2026-09-01&page=2',null,hr)).body.requests.length,6);
  assert.equal((await call(path+'&search=01%2F09%2F2026',null,hr)).body.total,56);
  assert.equal((await call(path+'&search=RECORDED%20ANNUAL',null,hr)).body.total,56);
  assert.equal((await call(path+'&search=Recreation%20leave',null,hr)).body.total,2);
  assert.equal((await call(path+'&search=Recorded%20explanation',null,hr)).body.total,0);
  assert.equal((await call(path+'&search=%25',null,hr)).body.total,0);
  assert.equal((await call('/requests?mode=mine&status=all&search='+recorded.id)).body.total,0);
  const outsider=await account({hr_access:true});await nominateApprover(pool,outsider.id);
  assert.equal((await call('/requests?mode=mine&status=all&search='+first.id,null,outsider)).body.total,0);
  assert.equal((await call(path+'&search='+first.id,null,outsider)).body.total,0);
  assert.equal((await call(path+'&search='+('x'.repeat(101)),null,hr)).status,422);
 });
 test('an applicant can submit without a separate preview and retry without reserving twice',async()=>{
  await customRoute();const data=application();
  const send=async()=>{
   const form=new FormData();for(const [key,value] of Object.entries(data))form.set(key,value);
   const session=await auth.createSession(owner.id),token=auth.buildTokenPayload(owner,session.tokenId,session.expiresAt);
   const response=await fetch(base+'/api/hr/government/workflow/requests',{method:'POST',headers:{Authorization:`Bearer ${token}`},body:form});
   return {status:response.status,body:await response.json()};
  };
  const first=await send(),retry=await send();
  assert.equal(first.status,201);assert.equal(retry.status,201);assert.equal(first.body.id,retry.body.id);
  const balance=(await l.loadContext(pool,employee.id)).entitlements.find(e=>e.code==='recreation');
  assert.equal(balance.held,'1.000000');
  assert.equal((await call('/requests?mode=mine&status=all')).body.total,1);
  const overlapping=await submit({...data,request_id:randomUUID()}).then(()=>null,error=>error);
  assert.match(overlapping.message,/overlap/);
 });
 test('hourly HTTP applications reserve and debit a schedule fraction, retain hours in views and payroll, and cancel holds',async()=>{
  await customRoute();
  const data={...application(),duration_unit:'hours',hours:'3.5'};
  const preview=await call('/preview',data);assert.equal(preview.status,200);assert.equal(preview.body.charge,'0.500000');assert.equal(preview.body.requested_hours,3.5);
  for(const invalid of [{hours:'0'},{hours:'25'},{hours:'2.001'},{end_date:'2026-11-03'},{duration_unit:'minutes'}])assert.ok([400,422].includes((await call('/preview',{...data,...invalid})).status));
  assert.equal((await call('/preview',{...data,hours:'8'})).body.eligible_for_preview,false);
  const form=new FormData();for(const [key,value] of Object.entries(data))form.set(key,value);
  const session=await auth.createSession(owner.id),token=auth.buildTokenPayload(owner,session.tokenId,session.expiresAt);
  const response=await fetch(base+'/api/hr/government/workflow/requests',{method:'POST',headers:{Authorization:`Bearer ${token}`},body:form});assert.equal(response.status,201);
  const r=await response.json();
  assert.equal((await l.loadContext(pool,employee.id)).entitlements.find(e=>e.code==='recreation').held,'0.500000');
  const list=await call('/requests?mode=mine&status=all');assert.equal(list.body.requests[0].hours,'3.5');assert.equal(list.body.requests[0].duration_unit,'hours');
  const view=await call(`/requests/${r.id}`);assert.equal(view.body.hours,'3.5');
  await assert.rejects(submit({...data,request_id:data.request_id,hours:'2'}),/different application/);
  await assert.rejects(decide(r.id),/Confirm the application details/);
  await decide(r.id,{certification_confirmed:true});const granted=await w.getRequest(pool,r.id);
  assert.equal(granted.status,'approved');assert.equal(granted.grant_snapshot.input.hours,'3.5');
  const downloaded=await call(`/requests/${r.id}/pdf`);assert.equal(downloaded.status,200);
  const {generatedPdfText}=await import('../test-support/pdfText.js');
  const {PDFDocument}=await import('pdf-lib');assert.equal((await PDFDocument.load(downloaded.body)).getPageCount(),1);assert.ok((await PDFDocument.load(granted.final_pdf)).getPageCount()>1);
  const printed=await generatedPdfText(downloaded.body);assert.match(printed,/Naoero Public Service/);assert.match(printed,/3.5 hours \([0-9.]+ days from the leave balance\)/);
  // Email, position and the next service anniversary come from the employee and entitlement records.
  await pool.query("UPDATE hr_employees SET email='applicant@example.test',position_title='Synthetic Accountant' WHERE id=$1",[employee.id]);
  const nextDue=(await pool.query("SELECT to_char(MAX(period_end)+1,'YYYY-MM-DD') AS d FROM hr_gov_entitlements WHERE id=ANY($1::uuid[])",[granted.grant_snapshot.balances.map(b=>b.entitlement_id)])).rows[0].d;
  const anniversary=nextDue&&new Intl.DateTimeFormat('en-GB',{day:'2-digit',month:'short',year:'numeric',timeZone:'UTC'}).format(new Date(nextDue));
  const detailed=await generatedPdfText((await call(`/requests/${r.id}/pdf`)).body);
  assert.match(detailed,/applicant@example\.test/);assert.match(detailed,/Synthetic Accountant/);assert.ok(anniversary&&detailed.includes(anniversary),anniversary);
  assert.deepEqual((await w.getRequest(pool,r.id)).final_pdf,granted.final_pdf);
  const {payrollLines}=await import('../lib/governmentLeavePayrollRules.js');
  const payroll=payrollLines([granted],{[employee.id]:{payroll_id:'0007',name:employee.display_name}},data.start_date,data.end_date);
  assert.equal(payroll.lines[0].scheduled_hours,'3.5');assert.equal(payroll.lines[0].annual_debit,'0.500000');
  assert.equal((await l.loadContext(pool,employee.id)).entitlements.find(e=>e.code==='recreation').balance,'19.500000');
  const second=await submit({...application('recreation','2026-11-04'),duration_unit:'hours',hours:'1.75'});
  await w.cancelRequest(pool,{user:user(owner),actor:owner,id:second.id,reason});
  const balance=(await l.loadContext(pool,employee.id)).entitlements.find(e=>e.code==='recreation');assert.equal(Number(balance.held),0);assert.equal(balance.balance,'19.500000');
 });
 test('one HR verification comment covers required evidence with independent authority and documents still enforced',async()=>{
  await customRoute();
  const special=await submit(application('special'));
  const comment='I have reviewed the evidence and confirmed it';
  assert.equal((await call(`/requests/${special.id}/evidence-review`,{reason:comment,verification_comment:comment},owner)).status,403);
  const verified=await call(`/requests/${special.id}/evidence-review`,{reason:comment,verification_comment:comment},hr);assert.equal(verified.status,200);
  await decide(special.id);assert.equal((await w.getRequest(pool,special.id)).status,'approved');
  const medical=await submit({...application('medical','2026-11-06'),duration_unit:'hours',hours:'1.75'});
  assert.equal((await call(`/requests/${medical.id}/evidence-review`,{reason:comment,verification_comment:comment},hr)).status,200);
  await decide(medical.id);const grant=(await w.getRequest(pool,medical.id)).grant_snapshot;
  assert.equal(grant.medical_uncertified.committed_including_this_request,1);assert.equal(grant.charge,'0.250000');
  const certifiedData={...application('medical','2026-11-10'),medical_mode:'certificate'};
  await assert.rejects(submit(certifiedData),/Attach the medical certificate/);
  const document={file_name:'certificate.pdf',content_type:'application/pdf',byte_size:18,sha256:'a'.repeat(64),file_data:Buffer.from('%PDF-test evidence')};
  const certified=await submit(certifiedData,[document]);
  assert.equal((await call(`/requests/${certified.id}/evidence-review`,{reason:comment,verification_comment:comment},hr)).status,200);
  const reviewed=(await pool.query('SELECT evidence_verification FROM hr_gov_evidence_reviews WHERE request_id=$1',[certified.id])).rows[0].evidence_verification;
  assert.equal(reviewed.certificate_reviewed,true);assert.equal(reviewed.covers_start,certifiedData.start_date);assert.equal(reviewed.document_hashes[0],document.sha256);
 });
 test('an authorised approver certifies, verifies and grants in one retry-safe transaction',async()=>{
  await customRoute();
  const approver=officers.department.account;
  await grantAccess(pool,approver.id,{hr_admin:true});
  const r=await submit(application('special')),view=await call(`/requests/${r.id}`,null,approver),stage=view.body.stages[0];
  assert.equal(view.body.can_verify_evidence,true);
  const data={stage_id:stage.id,binding_id:stage.binding.id,event_key:randomUUID(),decision:'approved',note:reason,certification_confirmed:true,verify_evidence:true,verification_comment:reason};
  assert.equal((await call(`/requests/${r.id}/decisions`,{...data,certification_confirmed:false},approver)).status,400);
  assert.equal((await call(`/requests/${r.id}/decisions`,{...data,verification_comment:'short'},approver)).status,422);
  assert.equal((await call(`/requests/${r.id}/decisions`,data,approver)).status,200);
  assert.equal((await call(`/requests/${r.id}/decisions`,data,approver)).status,200);
  const granted=await w.getRequest(pool,r.id);
  assert.equal(granted.status,'approved');assert.equal(granted.grant_snapshot.evidence_review.actor_id,approver.id);assert.ok(granted.final_pdf.length>100);
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM hr_gov_evidence_reviews WHERE request_id=$1',[r.id])).rows[0].n,1);
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM hr_gov_decisions WHERE request_id=$1',[r.id])).rows[0].n,1);
  const balance=(await l.loadContext(pool,employee.id)).entitlements.find(e=>e.code==='special');assert.equal(balance.balance,'2.000000');assert.equal(Number(balance.held),0);
 });
 test('combined verification requires current HR authority and retains the certificate facts',async()=>{
  await customRoute();const approver=officers.department.account;
  const document={file_name:'certificate.pdf',content_type:'application/pdf',byte_size:18,sha256:'b'.repeat(64),file_data:Buffer.from('%PDF-test evidence')};
  const r=await submit({...application('medical'),medical_mode:'certificate'},[document]);
  const view=await w.requestView(pool,user(hr),r.id),stage=view.stages[0];
  const data={stage_id:stage.id,binding_id:stage.binding.id,event_key:randomUUID(),decision:'approved',note:reason,certification_confirmed:true,verify_evidence:true,verification_comment:reason};
  assert.equal((await call(`/requests/${r.id}/decisions`,data,approver)).status,403);
  await grantAccess(pool,approver.id,{hr_admin:true});
  assert.equal((await call(`/requests/${r.id}`,null,approver)).body.can_verify_evidence,true);
  await pool.query("DELETE FROM reviewer_capabilities WHERE reviewer_id=$1 AND capability='hr_admin'",[approver.id]);
  assert.equal((await call(`/requests/${r.id}/decisions`,data,approver)).status,403);
  await grantAccess(pool,approver.id,{hr_admin:true});
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM hr_gov_evidence_reviews WHERE request_id=$1',[r.id])).rows[0].n,0);
  assert.equal((await w.getRequest(pool,r.id)).status,'pending');
  assert.equal((await call(`/requests/${r.id}/decisions`,data,approver)).status,200);
  const saved=(await w.getRequest(pool,r.id)).grant_snapshot.evidence_review.evidence_verification;
  assert.equal(saved.certificate_reviewed,true);assert.equal(saved.covers_start,'2026-11-02');assert.deepEqual(saved.document_hashes,[document.sha256]);
 });
 test('combined approval retains a valid HR review completed while the application was open',async()=>{
  await customRoute();const approver=officers.department.account;
  await grantAccess(pool,approver.id,{hr_admin:true});
  const r=await submit(application('special')),stage=(await w.requestView(pool,user(hr),r.id)).stages[0];
  await evidence(r.id);
  const data={stage_id:stage.id,binding_id:stage.binding.id,event_key:randomUUID(),decision:'approved',note:reason,certification_confirmed:true,verify_evidence:true,verification_comment:reason};
  assert.equal((await call(`/requests/${r.id}/decisions`,data,approver)).status,200);
  assert.equal((await w.getRequest(pool,r.id)).grant_snapshot.evidence_review.actor_id,hr.id);
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM hr_gov_evidence_reviews WHERE request_id=$1',[r.id])).rows[0].n,1);
 });
 test('a failed final grant rolls back the combined evidence review and preserves the balance hold',async()=>{
  await customRoute([{level:'division',label:'Division approver'},{level:'department',label:'Head of Department'}]);
  const approver=officers.department.account;
  await grantAccess(pool,approver.id,{hr_admin:true});
  const r=await submit(application('special'));await decide(r.id);
  await pool.query("UPDATE reviewers SET status='inactive' WHERE id=$1",[officers.division.account.id]);
  const stage=(await w.requestView(pool,user(hr),r.id)).stages[1];
  const data={stage_id:stage.id,binding_id:stage.binding.id,event_key:randomUUID(),decision:'approved',note:reason,certification_confirmed:true,verify_evidence:true,verification_comment:reason};
  assert.equal((await call(`/requests/${r.id}/decisions`,data,approver)).status,409);
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM hr_gov_evidence_reviews WHERE request_id=$1',[r.id])).rows[0].n,0);
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM hr_gov_decisions WHERE request_id=$1',[r.id])).rows[0].n,1);
  const balance=(await l.loadContext(pool,employee.id)).entitlements.find(e=>e.code==='special');assert.equal(balance.balance,'3.000000');assert.equal(balance.held,'1.000000');
  await pool.query("UPDATE reviewers SET status='active' WHERE id=$1",[officers.division.account.id]);
  assert.equal((await call(`/requests/${r.id}/decisions`,data,approver)).status,200);
  assert.equal((await w.getRequest(pool,r.id)).status,'approved');
 });
 test('one comment also verifies the retained assigned HR stage',async()=>{
  const special=await submit(application('special'));
  await decide(special.id);await decide(special.id);
  const view=await w.requestView(pool,user(hr),special.id),stage=view.stages[view.stage_index];assert.equal(stage.level,'hr_verifier');
  const comment='I have reviewed the evidence and confirmed it';
  const response=await call(`/requests/${special.id}/decisions`,{stage_id:stage.id,binding_id:stage.binding.id,event_key:randomUUID(),decision:'approved',note:comment,verification_comment:comment},officers.hr_verifier.account);
  assert.equal(response.status,200);
  const saved=(await pool.query('SELECT evidence_verification FROM hr_gov_decisions WHERE stage_id=$1',[stage.id])).rows[0];assert.equal(saved.evidence_verification.justification_accepted,true);
 });
 test('nested one-level approval stops at the actual division and retains older parent-unit applications',async()=>{
  await customRoute([{level:'division',label:'Divisional Chief'}]);
  const old=await submit();
  const {child,leafAccount}=await treasuryHierarchy({move:false});
  // Adding real divisions must not remove authority from an already submitted application.
  await decide(old.id,{},officers.division.account);
  assert.equal((await w.getRequest(pool,old.id)).status,'approved');
  await pool.query('UPDATE hr_employees SET division_id=$2,division_code=$3 WHERE id=$1',[employee.id,child.id,child.name]);
  const next=await submit(application('recreation','2026-11-05'));
  const view=await w.requestView(pool,user(hr),next.id);
  assert.deepEqual(view.stages.map(s=>s.level),['division']);
  assert.equal(view.stages[0].binding.reviewer_id,leafAccount.id);
  assert.equal((await pool.query('SELECT division_id FROM hr_approval_assignments WHERE id=$1',[view.stages[0].binding.assignment_id])).rows[0].division_id,child.id);
  await assert.rejects(decide(next.id,{},officers.parent_division.account),e=>e.status===403);
  await assert.rejects(decide(next.id,{},officers.department.account),e=>e.status===403);
  await decide(next.id,{},leafAccount);
  const approved=await w.getRequest(pool,next.id);
  assert.equal(approved.status,'approved');assert.equal(approved.grant_snapshot.stages.length,1);assert.ok(approved.final_pdf.length>100);
 });
 test('nested two and three level routes select Treasury separately from the Finance HoD',async()=>{
  const {leafAccount}=await treasuryHierarchy();
  const stages=[{level:'division',label:'Division'},{level:'parent_division',label:'Treasury'},{level:'department',label:'Finance HoD'}];
  const two=await customRoute(stages.slice(0,2));
  const first=await submit();
  await customRoute(stages,department.id,two.id);
  assert.deepEqual((await w.requestView(pool,user(hr),first.id)).stages.map(s=>s.level),['division','parent_division']);
  await assert.rejects(decide(first.id,{},officers.parent_division.account),e=>e.status===403);
  await decide(first.id,{},leafAccount);assert.equal((await w.getRequest(pool,first.id)).status,'pending');
  await assert.rejects(decide(first.id,{},officers.department.account),e=>e.status===403);
  await decide(first.id,{},officers.parent_division.account);assert.equal((await w.getRequest(pool,first.id)).status,'approved');
  const second=await submit(application('recreation','2026-11-05'));
  assert.deepEqual((await w.requestView(pool,user(hr),second.id)).stages.map(s=>s.level),['division','parent_division','department']);
  await decide(second.id,{},leafAccount);await decide(second.id,{},officers.parent_division.account);
  assert.equal((await w.getRequest(pool,second.id)).status,'pending');
  await decide(second.id,{},officers.department.account);
  const approved=await w.getRequest(pool,second.id);
  assert.equal(approved.status,'approved');assert.equal(approved.grant_snapshot.stages.length,3);assert.ok(approved.final_pdf.length>100);
 });
 test('a new parent unit placement requires an actual child before Government submission',async()=>{
  const {child}=await treasuryHierarchy();
  await customRoute([{level:'division',label:'Divisional Chief'}]);
  await pool.query('UPDATE hr_employees SET division_id=$2 WHERE id=$1',[employee.id,division.id]);
  await assert.rejects(submit(),/actual division/);
  const directory=await import('../services/employeeDirectory.js');
  const assignment={department_id:department.id,approver_employee_id:officers.department.employee.id,effective_from:'2026-01-01'};
  await assert.rejects(directory.assignLeaveApprover(pool,{assignment:{...assignment,level:'division',division_id:division.id},actor:hr,reason}),/division under/);
  await assert.rejects(directory.assignLeaveApprover(pool,{assignment:{...assignment,level:'parent_division',division_id:child.id},actor:hr,reason}),/parent unit/);
 });
 test('one nominated HoD grants once after separate private HR evidence verification',async()=>{
  const route=await customRoute(),r=await submit(application('special','2026-11-02'));
  const initial=await w.requestView(pool,user(hr),r.id);assert.equal(initial.stages.length,1);assert.equal(initial.stages[0].label,'Treasury Head of Department');assert.equal(initial.approval_route.id,route.id);assert.equal(initial.evidence_review_required,true);
  await assert.rejects(decide(r.id),/HR evidence verification is missing/);assert.equal((await l.loadContext(pool,employee.id)).entitlements.find(e=>e.code==='special').balance,'3.000000');assert.equal((await pool.query('SELECT count(*)::int AS n FROM hr_gov_decisions WHERE request_id=$1',[r.id])).rows[0].n,0);
  await assert.rejects(evidence(r.id,owner),e=>e.status===403);await assert.rejects(evidence(r.id,officers.department.account),e=>e.status===403);
  await evidence(r.id);await evidence(r.id);assert.equal((await call(`/requests/${r.id}`,null,officers.department.account)).body.reason,null);
  await decide(r.id);const granted=await w.getRequest(pool,r.id);assert.equal(granted.status,'approved');assert.equal(granted.grant_snapshot.stages.length,1);assert.equal(granted.grant_snapshot.evidence_review.actor_id,hr.id);assert.equal((await l.loadContext(pool,employee.id)).entitlements.find(e=>e.code==='special').balance,'2.000000');assert.ok(granted.final_pdf.length>100);
 });
 test('a configured one-level Recreation route needs only its nominated final approver',async()=>{
  await customRoute();const r=await submit(),view=await w.requestView(pool,user(hr),r.id);assert.equal(view.stages.length,1);assert.equal(view.evidence_review_required,false);assert.equal(view.can_verify_evidence,false);await decide(r.id);assert.equal((await w.getRequest(pool,r.id)).status,'approved');assert.equal((await pool.query('SELECT count(*)::int AS n FROM hr_gov_decisions WHERE request_id=$1',[r.id])).rows[0].n,1);
 });
 test('one division level selects each division nominee and grants once without a HoD stage',async()=>{
  const otherDivision=(await pool.query("INSERT INTO hr_divisions(name,department_id) VALUES('Synthetic second division',$1) RETURNING *",[department.id])).rows[0];
  // Its division nomination below is what makes it an approver.
  const otherAccount=await account({hr_access:true});
  const otherEmployee=(await pool.query("INSERT INTO hr_employees(display_name,reviewer_id,department_id,division_id) VALUES('Synthetic second division approver',$1,$2,$3) RETURNING *",[otherAccount.id,department.id,otherDivision.id])).rows[0];
  await pool.query("INSERT INTO hr_approval_assignments(level,department_id,division_id,approver_employee_id,effective_from,reason) VALUES('division',$1,$2,$3,'2026-01-01',$4)",[department.id,otherDivision.id,otherEmployee.id,reason]);
  await customRoute([{level:'division',label:'Divisional Chief'}]);
  const first=await submit(),firstView=await w.requestView(pool,user(hr),first.id);
  assert.deepEqual(firstView.stages.map(s=>s.level),['division']);assert.equal(firstView.stages[0].binding.reviewer_id,officers.division.account.id);
  await assert.rejects(decide(first.id,{},otherAccount),e=>e.status===403);
  await assert.rejects(decide(first.id,{},officers.department.account),e=>e.status===403);
  await decide(first.id,{},officers.division.account);const firstGranted=await w.getRequest(pool,first.id);
  assert.equal(firstGranted.status,'approved');assert.equal(firstGranted.grant_snapshot.stages.length,1);assert.ok(firstGranted.final_pdf.length>100);
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM hr_gov_decisions WHERE request_id=$1',[first.id])).rows[0].n,1);
  await pool.query('UPDATE hr_employees SET division_id=$2,division_code=$3 WHERE id=$1',[employee.id,otherDivision.id,otherDivision.name]);
  const second=await submit(application('recreation','2026-11-05')),secondView=await w.requestView(pool,user(hr),second.id);
  assert.deepEqual(secondView.stages.map(s=>s.level),['division']);assert.equal(secondView.stages[0].binding.reviewer_id,otherAccount.id);
  await assert.rejects(decide(second.id,{},officers.division.account),e=>e.status===403);
  await decide(second.id,{},otherAccount);assert.equal((await w.getRequest(pool,second.id)).status,'approved');
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM hr_gov_decisions WHERE request_id=$1',[second.id])).rows[0].n,1);
 });
 test('two levels remain ordered and revisions affect new applications only',async()=>{
  const two=[{level:'division',label:'Treasury first approver'},{level:'department',label:'Treasury HoD'}],route=await customRoute(two),r=await submit();
  await customRoute([{level:'department',label:'Revised HoD'}],department.id,route.id);
  await assert.rejects(customRoute(two,department.id,route.id),/route changed/);
  const old=await w.requestView(pool,user(hr),r.id);assert.deepEqual(old.stages.map(s=>s.label),two.map(s=>s.label));await assert.rejects(decide(r.id,{},officers.department.account),e=>e.status===403);
  await decide(r.id);await decide(r.id);assert.equal((await w.getRequest(pool,r.id)).status,'approved');
  const next=await submit(application('special','2026-11-05'));assert.deepEqual((await w.requestView(pool,user(hr),next.id)).stages.map(s=>s.label),['Revised HoD']);
 });
 test('route configuration validates scope and duplicate levels, retains revisions, and fails closed on stale authority',async()=>{
  const data={department_id:department.id,stages:[{level:'department',label:'HoD'}],source_reference:'Synthetic signed route',reason};
  assert.equal((await call('/approval-route',data,owner)).status,403);assert.equal((await call('/approval-route',{...data,stages:[data.stages[0],data.stages[0]]},hr)).status,400);
  await customRoute(undefined,null);const effective=await routes.approvalRouteSettings(pool,department.id);assert.equal(effective.latest,null);assert.equal(effective.effective.configured,true);
  const r=await submit(application('medical','2026-11-02')),hrEntry=await pool.query('SELECT reviewer_id FROM hr_employees WHERE id=$1',[employee.id]);assert.equal(hrEntry.rows[0].reviewer_id,owner.id);
  await assert.rejects(evidence(r.id,hr,{evidence_reviewed:false}),/confirm the source/);await evidence(r.id);
  await pool.query("DELETE FROM reviewer_capabilities WHERE reviewer_id=$1 AND capability='hr_admin'",[hr.id]);await assert.rejects(decide(r.id),/verifier.*authority changed/);
 });
 test('short-route certificate review checks complete coverage and self-review, and evidence audit failure rolls back',async()=>{
  await customRoute();const r=await submit({...application('medical','2026-11-02'),medical_mode:'certificate'},[{file_name:'synthetic.pdf',content_type:'application/pdf',byte_size:5,sha256:'synthetic-certificate',file_data:Buffer.from('%PDF-')}]);
  await assert.rejects(evidence(r.id,hr,{covers_end:'2026-11-01'}),/complete absence/);
  await pool.query("CREATE FUNCTION synthetic_evidence_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.action='hr.gov.evidence.verified' THEN RAISE EXCEPTION 'synthetic evidence audit failure'; END IF; RETURN NEW; END; $$; CREATE TRIGGER synthetic_evidence_failure BEFORE INSERT ON audit_log FOR EACH ROW EXECUTE FUNCTION synthetic_evidence_failure()");
  try{await assert.rejects(evidence(r.id),/synthetic evidence audit failure/);assert.equal((await pool.query('SELECT count(*)::int AS n FROM hr_gov_evidence_reviews')).rows[0].n,0);}finally{await pool.query('DROP TRIGGER synthetic_evidence_failure ON audit_log; DROP FUNCTION synthetic_evidence_failure()');}
  await evidence(r.id);await decide(r.id);assert.equal((await w.getRequest(pool,r.id)).status,'approved');
  await pool.query('UPDATE hr_employees SET reviewer_id=$1 WHERE id=$2',[hr.id,employee.id]);const assisted=await w.submitRequest(pool,{user:user(hr),actor:hr,employeeId:employee.id,data:application('special','2026-11-05'),assisted:true});await assert.rejects(evidence(assisted.id),/different HR officer/);
 });
 test('saving leave types does not let the HR officer approve leave themselves',async()=>{
  await w.saveLeaveTypes(pool,{user:user(hr),actor:hr,employeeId:employee.id,data:{enabled_codes:['medical','special'],medical_history:[]}});assert.deepEqual((await w.configurationFor(pool,employee.id)).enabled_codes,['medical','special']);
  const request=await submit(application('medical'));await assert.rejects(decide(request.id,{},owner),e=>e.status===403);
 });
 test('pausing leave types stops new submissions and preserves oversized historical balances',async()=>{
  await w.saveLeaveTypes(pool,{user:user(hr),actor:hr,employeeId:employee.id,data:{enabled_codes:[],medical_history:[]}});await assert.rejects(submit(),/not switched on/);
  const special=(await l.loadContext(pool,employee.id)).entitlements.find(e=>e.code==='special');await l.correctLedger(pool,{user:user(hr),actor:hr,employeeId:employee.id,data:{entitlement_id:special.id,amount:'2',effective_date:'2026-10-07',event_key:randomUUID(),source_reference:'Preserved signed historical transition credit',reason}});
  await assert.rejects(configure(['special']),/exceeds the standard/);assert.equal((await l.loadContext(pool,employee.id)).entitlements.find(e=>e.code==='special').balance,'5.000000');
 });
 test('all required offices act in order; no administrator bypass; final grant posts once and PDF remains frozen',async()=>{
  const data=application(),r=await submit(data);assert.equal((await submit(data)).id,r.id);await assert.rejects(submit({...data,reason:'Changed submitted reason text'}),/request key/);
  assert.equal((await l.loadContext(pool,employee.id)).entitlements.find(e=>e.code==='recreation').held,'1.000000');await assert.rejects(decide(r.id,{},hr),e=>e.status===403);
  const initial=await w.requestView(pool,user(hr),r.id),final=initial.stages.at(-1);await assert.rejects(w.decideRequest(pool,{user:user(officers.chief_secretary.account),actor:officers.chief_secretary.account,id:r.id,data:{stage_id:final.id,binding_id:final.binding.id,event_key:randomUUID(),decision:'approved',note:reason}}),/stage changed/);
  for(let i=0;i<4;i++)await decide(r.id);assert.equal((await w.getRequest(pool,r.id)).status,'pending');assert.equal((await l.loadContext(pool,employee.id)).entitlements.find(e=>e.code==='recreation').balance,'20.000000');
  const last=await w.requestView(pool,user(hr),r.id),stage=last.stages[last.stage_index],decision={stage_id:stage.id,binding_id:stage.binding.id,event_key:randomUUID(),decision:'approved',note:reason};
  await w.decideRequest(pool,{user:user(officers.chief_secretary.account),actor:officers.chief_secretary.account,id:r.id,data:decision});await w.decideRequest(pool,{user:user(officers.chief_secretary.account),actor:officers.chief_secretary.account,id:r.id,data:decision});
  const granted=await w.getRequest(pool,r.id);assert.equal(granted.status,'approved');assert.equal((await l.loadContext(pool,employee.id)).entitlements.find(e=>e.code==='recreation').balance,'19.000000');assert.ok(granted.final_pdf.subarray(0,5).toString()==='%PDF-');
  const bytes=Buffer.from(granted.final_pdf);await pool.query("UPDATE hr_employees SET display_name='Changed later profile' WHERE id=$1",[employee.id]);assert.deepEqual((await w.getRequest(pool,r.id)).final_pdf,bytes);await assert.rejects(pool.query("UPDATE hr_gov_requests SET charge=99 WHERE id=$1",[r.id]),/immutable/);
  await writeFile('/tmp/government-leave-package-3-approved.pdf',bytes);
 });
 test('rejection/cancellation releases once and a granted request cannot be erased; Secretary refusal needs consultation and alternative',async()=>{
  const r=await submit();await decide(r.id);await decide(r.id);await decide(r.id);
  await assert.rejects(decide(r.id,{decision:'rejected'}),/operational reasons/);await decide(r.id,{decision:'rejected',operational_refusal:true,alternative_date:'2026-12-01',consultation_reference:'Synthetic employee consultation and alternative agreed'});
  assert.equal((await w.getRequest(pool,r.id)).status,'rejected');assert.equal((await l.loadContext(pool,employee.id)).entitlements.find(e=>e.code==='recreation').held,'0');
  const second=await submit(application('special'));await w.cancelRequest(pool,{user:user(owner),actor:owner,id:second.id,reason});await w.cancelRequest(pool,{user:user(owner),actor:owner,id:second.id,reason});await assert.rejects(decide(second.id),/already completed/);
  const third=await submit(application('special','2026-11-03'));await grant(third.id);await assert.rejects(w.cancelRequest(pool,{user:user(owner),actor:owner,id:third.id,reason}),/assisted amendment/);
 });
 test('temporary medical ten-day pool requires uploaded and verified certificate; HR checks complete date coverage',async()=>{
  await pool.query("UPDATE hr_employee_service_periods SET employment_category='temporary',is_intern=TRUE WHERE employee_id=$1",[employee.id]);
  const data={...application('medical','2026-11-02','2026-11-13'),medical_mode:'certificate'};await assert.rejects(submit(data),/Attach the medical certificate/);
  const doc={file_name:'synthetic.pdf',content_type:'application/pdf',byte_size:12,sha256:'synthetic-only',file_data:Buffer.from('%PDF-1.7\ntest')};const r=await submit(data,[doc]);assert.equal((await w.getRequest(pool,r.id)).charge,'10.000000');
  await decide(r.id);await decide(r.id);await assert.rejects(decide(r.id,{covers_end:'2026-11-03'}),/complete absence/);await decide(r.id);await decide(r.id);await decide(r.id);
  assert.equal((await l.loadContext(pool,employee.id)).entitlements.find(e=>e.code==='medical').balance,'0.000000');
  const saved=(await w.getRequest(pool,r.id)).grant_snapshot;assert.equal(saved.medical_mode,'certificate');assert.equal(saved.medical_uncertified.committed_including_this_request,0);assert.equal(saved.medical_tracking.certified.approved_days,'10.000000');assert.equal(saved.medical_tracking.certified.pending_days,'0.000000');assert.equal(saved.medical_tracking.shared.balance,'0.000000');
 });
 test('pending uncertified occasions reserve the counter, cancellation frees it, and sick days in a row are noted, not refused',async()=>{
  const a=await submit(application('medical','2026-11-02')),b=await submit(application('medical','2026-11-04')),c=await submit(application('medical','2026-11-06'));
  await assert.rejects(submit(application('medical','2026-11-10')),/sick days without an MC for this service year are used/);
  const next_to=await w.previewRequest(pool,user(owner),employee.id,{...application('medical','2026-11-09'),medical_mode:'certificate'});assert.deepEqual(next_to.issues,[]);assert.deepEqual(next_to.warnings,['Next to sick leave without an MC (06/11/2026).']);
  await w.cancelRequest(pool,{user:user(owner),actor:owner,id:b.id,reason});const next=await submit(application('medical','2026-11-12'));assert.ok(next.id);await grant(a.id);await grant(c.id);
  const saved=(await w.getRequest(pool,a.id)).grant_snapshot;assert.equal(saved.medical_mode,'exemption');assert.equal(saved.medical_uncertified.committed_including_this_request,3);assert.equal(saved.medical_tracking.uncertified.approved_occasions,1);assert.equal(saved.medical_tracking.uncertified.pending_occasions,2);assert.equal(saved.medical_tracking.uncertified.remaining_occasions,0);
 });
 test('concurrent applications cannot overspend Special and overlap cannot be submitted across types',async()=>{
  const first=application('special','2026-11-02','2026-11-03'),second=application('special','2026-11-05','2026-11-06');const result=await Promise.allSettled([submit(first),submit(second)]);assert.equal(result.filter(r=>r.status==='fulfilled').length,1);
  const r=result.find(r=>r.status==='fulfilled').value,stored=await w.getRequest(pool,r.id);await assert.rejects(submit(application('medical',stored.start_date)),/overlap/);
  await grant(r.id);const special=(await l.loadContext(pool,employee.id)).entitlements.find(e=>e.code==='special');
  await l.correctLedger(pool,{user:user(hr),actor:hr,employeeId:employee.id,data:{entitlement_id:special.id,amount:'1',effective_date:'2026-10-07',event_key:randomUUID(),source_reference:'Synthetic unsupported extra annual Special credit',reason}});
  await assert.rejects(configure(['special']),/single annual pool/);
  await assert.rejects(submit(application('special','2026-11-12')),/single annual pool/);
 });
 test('placement transfer, revoked capability and calendar successor cannot silently change a pending grant',async()=>{
  const r=await submit();const old=await l.loadContext(pool,employee.id),calendar=old.calendars[0];await l.createCalendar(pool,{user:user(hr),actor:hr,data:{label:'Corrected synthetic calendar',effective_from:calendar.effective_from,effective_to:calendar.effective_to,holidays:[{date:'2026-11-02',name:'Synthetic added holiday'}],supersedes_id:calendar.id,source_reference:'Synthetic corrected gazette',reason}});
  await assert.rejects(decide(r.id),/no chargeable|calculation changed/);await w.cancelRequest(pool,{user:user(hr),actor:hr,id:r.id,reason});
  const second=await submit(application('special','2026-11-03'));await pool.query("UPDATE hr_approval_assignments SET effective_to=(NOW() AT TIME ZONE 'Pacific/Nauru')::date-1 WHERE approver_employee_id=$1",[officers.division.employee.id]);await assert.rejects(decide(second.id),/office assignment changed/);
  await pool.query('UPDATE hr_approval_assignments SET effective_to=NULL WHERE approver_employee_id=$1',[officers.division.employee.id]);await pool.query('UPDATE hr_employees SET division_id=NULL WHERE id=$1',[employee.id]);await assert.rejects(decide(second.id),/Placement changed/);await assert.rejects(w.requestView(pool,user(officers.division.account),second.id),/Request not found/);assert.equal((await call('/requests?mode=queue',null,officers.division.account)).body.total,0);
 });
 test('self-approval uses a signed substitute but Chief Secretary cannot be replaced with HOD delegation',async()=>{
  await pool.query('UPDATE hr_approval_assignments SET approver_employee_id=$1 WHERE level=\'division\'',[employee.id]);owner.permissions.hr_leave_approve=true;
  const r=await submit(),view=await w.requestView(pool,user(hr),r.id);assert.match(view.stages[0].issue,/Self-approval/);await assert.rejects(decide(r.id,{},owner),/Self-approval/);
  await w.rebindStage(pool,{user:user(hr),actor:hr,id:r.id,stageId:view.stages[0].id,data:{substitute_employee_id:officers.department.employee.id,source_reference:'Signed case-specific authorised division substitute',reason}});await decide(r.id,{},officers.department.account);
  await assert.rejects(w.rebindStage(pool,{user:user(hr),actor:hr,id:r.id,stageId:view.stages.at(-1).id,data:{substitute_employee_id:officers.department.employee.id,source_reference:'Attempted unsupported HOD delegation',reason}}),/Chief Secretary must/);
 });
 test('missing or expired officeholders are explicit, consent closures preserve history and rebinding is audited',async()=>{
  const secretary=(await pool.query("SELECT * FROM hr_gov_consent_offices WHERE level='relevant_secretary'")).rows[0];await w.closeConsentOffice(pool,{user:user(hr),actor:hr,id:secretary.id,data:{effective_to:'2026-10-01',reason}});
  const r=await submit(),view=await w.requestView(pool,user(hr),r.id);assert.match(view.stages.find(s=>s.level==='relevant_secretary').issue,/missing officeholder/);
  await w.assignConsentOffice(pool,{user:user(hr),actor:hr,data:{level:'relevant_secretary',department_id:department.id,approver_employee_id:officers.relevant_secretary.employee.id,effective_from:'2026-10-02',source_reference:'Signed replacement Secretary office',reason}});
  await w.rebindStage(pool,{user:user(hr),actor:hr,id:r.id,stageId:view.stages.find(s=>s.level==='relevant_secretary').id,data:{source_reference:'Reviewed replacement office for submitted route',reason}});await grant(r.id);
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM hr_gov_consent_offices')).rows[0].n,3);
 });
 test('HTTP isolation: private reasons/files withheld from ordinary approvers, no clinical PDF bypass, paging and no client charge injection',async()=>{
  const data=application('medical','2026-11-02'),r=await submit(data);
  const outsider=await account({hr_access:true});await nominateApprover(pool,outsider.id);assert.equal((await call(`/requests/${r.id}`,null,outsider)).status,404);
  const approver=await call(`/requests/${r.id}`,null,officers.division.account);assert.equal(approver.status,200);assert.equal(approver.body.reason,null);assert.deepEqual(approver.body.documents,[]);assert.equal(approver.body.medical_review,undefined);assert.equal(approver.body.review_summary,undefined);assert.equal(approver.cache,'no-store');
  const centralList=await call('/requests?mode=all&status=pending',null,hr);assert.equal(centralList.status,200);assert.equal(centralList.body.total,1);assert.equal(centralList.body.requests[0].id,r.id);
  assert.equal((await call(`/requests/${r.id}/documents/${randomUUID()}`,null,officers.division.account)).status,404);
  const mine=await call('/requests?mode=mine&status=all&page=1');assert.equal(mine.body.page_size,50);assert.equal(mine.body.requests.length,1);assert.equal(mine.body.requests[0].reason,undefined);
  const preview=await call('/preview',{...application('special','2026-11-05'),charge:0,notice_date:'2000-01-01'});assert.equal(preview.body.charge,'1.000000');
  await grant(r.id);
  const calendar=await call('/calendar?from=2026-11-01&to=2026-11-30',null,owner);assert.equal(calendar.status,200);assert.equal(calendar.body.entries[0].id,r.id);assert.equal(calendar.body.entries[0].leave_type_name,'Approved government leave');assert.equal(calendar.body.entries[0].reason,undefined);
  assert.equal((await call('/calendar?from=2026-11-01&to=2026-11-30',null,outsider)).body.entries.length,0);
  assert.equal((await call('/calendar?from=2026-11-01&to=2026-11-30&view=all',null,hr)).body.entries.length,1);
assert.equal((await call(`/requests/${r.id}/pdf`,null,officers.chief_secretary.account)).status,404);assert.equal((await call(`/requests/${r.id}/pdf`)).status,200);
  // Per-request salary acknowledgement was retired: Salary Unit receipts are recorded per payroll register.
  assert.equal((await call(`/requests/${r.id}/salary-acknowledgement`,{reference:'Synthetic Salary Unit register',reason},hr)).status,404);
 });
 test('team calendar shows colleagues in the same unit as On leave and your own leave by name; all departments is Central HR only, with types',async()=>{
  const r=await submit(application('medical','2026-11-04'));
  const teammate=await account({hr_access:true,hr_leave_apply:true});
  await pool.query("INSERT INTO hr_employees(display_name,reviewer_id,department_id,division_id) VALUES('Synthetic teammate',$1,$2,$3)",[teammate.id,department.id,division.id]);
  const otherDepartment=(await pool.query("INSERT INTO hr_departments(name) VALUES($1) RETURNING *",[`Synthetic other unit ${randomUUID()}`])).rows[0];
  const stranger=await account({hr_access:true,hr_leave_apply:true});
  await pool.query("INSERT INTO hr_employees(display_name,reviewer_id,department_id) VALUES('Synthetic stranger',$1,$2)",[stranger.id,otherDepartment.id]);
  const path=view=>`/calendar?from=2026-11-01&to=2026-11-30&view=${view}`;
  const team=(await call(path('team'),null,teammate)).body.entries;
  assert.equal(team.length,1);assert.equal(team[0].id,r.id);assert.equal(team[0].leave_type_name,'On leave');assert.equal(team[0].own,false);assert.equal(team[0].leave_code,null);
  for(const field of ['reason','documents','medical_mode','code','days','department_code'])assert.equal(team[0][field],undefined);
  const own=(await call(path('team'))).body.entries;
  assert.equal(own.length,1);assert.equal(own[0].own,true);assert.equal(own[0].leave_code,'medical','the applicant sees their own leave named');
  assert.equal(own[0].department_name,department.name,'rows carry their unit for grouping');
  assert.equal((await call(path('team'),null,stranger)).body.entries.length,0,'another department is not your team');
  assert.deepEqual((await call('/calendar?from=2026-11-01&to=2026-11-30',null,teammate)).body.entries.map(e=>e.id),[r.id],'the team calendar is the default');
  for(const view of ['everyone','scope','mine'])assert.equal((await call(path(view),null,teammate)).status,422);
  assert.equal((await call(path('all'),null,teammate)).status,403,'all departments is for Central HR');
  const filtered=await call(`${path('all')}&department_id=${otherDepartment.id}`,null,hr);
  assert.equal(filtered.body.entries.length,0);assert.equal((await call(`${path('all')}&department_id=${department.id}`,null,hr)).body.entries[0].leave_code,'medical','Central HR sees the type');
 });
 test('calendar shows submitted leave with status, preserves scope and removes rejected or cancelled applications',async()=>{
  const r=await submit();
  const outside=await account({hr_access:true});
  const path='/calendar?from=2026-11-01&to=2026-11-30';
  let response=await call(path);
  assert.equal(response.status,200);assert.equal(response.body.entries.length,1);
  const entry=response.body.entries[0];
  assert.equal(entry.id,r.id);assert.equal(entry.status,'pending');assert.equal(entry.leave_type_name,'Submitted government leave');
  for(const field of ['reason','documents','medical_mode','code','application_snapshot'])assert.equal(entry[field],undefined);
  assert.equal((await call(path,null,outside)).body.entries.length,0);
  assert.equal((await call(`${path}&view=all`,null,hr)).body.entries[0].id,r.id);
  assert.equal((await call('/calendar?from=2026-12-01&to=2026-12-31')).body.entries.length,0);
  await grant(r.id);
  response=await call(path);assert.equal(response.body.entries[0].status,'approved');assert.equal(response.body.entries[0].leave_type_name,'Approved government leave');
  const cancelled=await submit(application('recreation','2026-11-05'));
  await w.cancelRequest(pool,{user:user(owner),actor:owner,id:cancelled.id,reason});
  const rejected=await submit(application('recreation','2026-11-06'));
  await decide(rejected.id,{decision:'rejected'});
  assert.deepEqual((await call(path)).body.entries.map(e=>e.id),[r.id]);
 });
 test('audit failure rolls back final grant, postings, PDF and decision together',async()=>{
  const r=await submit();for(let i=0;i<4;i++)await decide(r.id);await pool.query(`CREATE FUNCTION synthetic_gov_audit_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.action='hr.gov.stage.decided' THEN RAISE EXCEPTION 'synthetic audit failure'; END IF; RETURN NEW; END; $$; CREATE TRIGGER synthetic_gov_audit_failure BEFORE INSERT ON audit_log FOR EACH ROW EXECUTE FUNCTION synthetic_gov_audit_failure()`);
  try{await assert.rejects(decide(r.id),/synthetic audit failure/);assert.equal((await w.getRequest(pool,r.id)).status,'pending');assert.equal((await l.loadContext(pool,employee.id)).entitlements.find(e=>e.code==='recreation').balance,'20.000000');}finally{await pool.query('DROP TRIGGER synthetic_gov_audit_failure ON audit_log; DROP FUNCTION synthetic_gov_audit_failure()');}
  await decide(r.id);assert.equal((await w.getRequest(pool,r.id)).status,'approved');
 });
 async function plan(code='recreation'){const data={code,first_post_end:'2026-10-14',payroll_anchor:'2026-10-14',temporary_start:'appointment',source_reference:'Signed synthetic 26-period cumulative-floor and calendar proration approval',reason};return jobs.saveJobPlan(pool,{user:user(hr),actor:hr,employeeId:employee.id,data});}
 async function zeroRecreation(){const account=(await l.loadContext(pool,employee.id)).entitlements.find(e=>e.code==='recreation');await l.correctLedger(pool,{user:user(hr),actor:hr,employeeId:employee.id,data:{entitlement_id:account.id,amount:'-20',effective_date:'2026-10-01',event_key:randomUUID(),source_reference:'Synthetic zero posted Recreation balance',reason}});return account;}
 test('forecast funds leave through its end date, grants before payroll, and later payroll posts once',async()=>{
  const account=await zeroRecreation();await plan();
  const before=await call('/preview',application('recreation','2026-11-09','2026-11-10'));assert.equal(before.body.eligible_for_preview,false);
  const data=application('recreation','2026-11-10','2026-11-11');
  const preview=await call('/preview',data);assert.equal(preview.status,200);assert.equal(preview.body.eligible_for_preview,true,preview.body.issues.join(' '));
  assert.equal(preview.body.forecast.through_date,'2026-11-11');assert.equal(preview.body.forecast.projected_accrual,'2.307692');assert.equal(preview.body.forecast.forecast_used,'2.000000');
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM hr_gov_job_posts')).rows[0].n,0);
  const r=await submit(data);await grant(r.id);
  assert.equal((await w.getRequest(pool,r.id)).status,'approved');assert.equal((await l.loadContext(pool,employee.id)).entitlements.find(e=>e.id===account.id).balance,'-2.000000');
  assert.equal((await w.requestView(pool,user(owner),r.id)).forecast.forecast_used,'2.000000');
  const run=()=>jobs.runEmployeeJobs(pool,{user:user(hr),actor:hr,employeeId:employee.id,asOf:'2026-11-11',clockDate:'2026-11-11'});await run();await run();
  assert.equal((await l.loadContext(pool,employee.id)).entitlements.find(e=>e.id===account.id).balance,'0.307692');
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM hr_gov_job_posts WHERE code='recreation' AND event_kind='accrual'")).rows[0].n,3);
 });
 test('forecast preserves earlier and later reservations when the earlier request is approved first',async()=>{
  await zeroRecreation();await plan();const early=await submit(application('recreation','2026-11-02'));
  await assert.rejects(submit(application('recreation','2026-11-03')),/forecast Recreation/);
  const late=await submit(application('recreation','2026-11-11'));await grant(early.id);await grant(late.id);
  assert.equal((await w.getRequest(pool,early.id)).status,'approved');assert.equal((await w.getRequest(pool,late.id)).status,'approved');
  await assert.rejects(submit(application('recreation','2026-11-12')),/forecast Recreation/);
 });
 test('forecast permits the later grant first and payroll can credit an account with larger future holds',async()=>{
  await zeroRecreation();await plan();const early=await submit(application('recreation','2026-11-02')),late=await submit(application('recreation','2026-11-11'));
  await jobs.runEmployeeJobs(pool,{user:user(hr),actor:hr,employeeId:employee.id,asOf:'2026-10-14',clockDate:'2026-10-14'});
  let account=(await l.loadContext(pool,employee.id)).entitlements.find(e=>e.code==='recreation');assert.equal(account.balance,'0.769230');assert.equal(account.held,'2.000000');
  await grant(late.id);await grant(early.id);
  account=(await l.loadContext(pool,employee.id)).entitlements.find(e=>e.code==='recreation');assert.equal(account.balance,'-1.230770');assert.equal(account.held,'0');
 });
 test('forecast records the funding actually needed at grant when an earlier booking uses posted credit',async()=>{
  await plan();const late=await submit(application('recreation','2026-11-09','2026-12-04'));
  assert.equal((await w.getRequest(pool,late.id)).application_snapshot.evaluation.forecast.forecast_used,'0.000000');
  const early=await submit(application('recreation','2026-11-02'));await grant(early.id);await grant(late.id);
  const approved=await w.getRequest(pool,late.id);
  assert.equal(approved.grant_snapshot.evaluation.forecast.forecast_used,'1.000000');
  assert.equal(approved.application_snapshot.evaluation.forecast.forecast_used,'0.000000');
 });
 test('forecast reservations serialize competing requests and cancellation releases capacity',async()=>{
  await zeroRecreation();await plan();
  const attempts=await Promise.allSettled([submit(application('recreation','2026-11-02')),submit(application('recreation','2026-11-03'))]);
  assert.equal(attempts.filter(r=>r.status==='fulfilled').length,1);
  const accepted=attempts.find(r=>r.status==='fulfilled').value;
  await w.cancelRequest(pool,{user:user(owner),actor:owner,id:accepted.id,reason});
  assert.ok(await submit(application('recreation','2026-11-04')));
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM hr_gov_job_posts')).rows[0].n,0);
 });
 test('forecast cannot use unapproved schedules and rechecks changed accrual before a decision',async()=>{
  await zeroRecreation();let preview=await call('/preview',application());assert.equal(preview.body.eligible_for_preview,false);
  await plan();const r=await submit(application('recreation','2026-11-10','2026-11-11'));
  await l.addFoundationRecord(pool,{user:user(hr),actor:hr,employeeId:employee.id,kind:'exclusion',data:{start_date:'2026-10-15',end_date:'2026-11-11',kind:'other_excluded',source_reference:'Synthetic later certified uncredited service',reason}});
  await assert.rejects(decide(r.id),/forecast Recreation/);assert.equal((await w.getRequest(pool,r.id)).status,'pending');
  preview=await call('/preview',application('recreation','2026-11-12'));assert.equal(preview.body.eligible_for_preview,false);
 });
 test('forecast balance endpoint is read only, scoped and excludes already posted payroll dates',async()=>{
  await zeroRecreation();await plan();
  const session=await auth.createSession(owner.id),token=auth.buildTokenPayload(owner,session.tokenId,session.expiresAt);
  async function accountView(query){const response=await fetch(`${base}/api/hr/government/employees/${employee.id}/account?${query}`,{headers:{Authorization:`Bearer ${token}`}});return {status:response.status,body:await response.json()};}
  let result=await accountView('forecast_to=2026-11-11');assert.equal(result.status,200);assert.equal(result.body.accounts.find(a=>a.code==='recreation').forecast.projected_accrual,'2.307692');
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM hr_gov_job_posts')).rows[0].n,0);
  await jobs.runEmployeeJobs(pool,{user:user(hr),actor:hr,employeeId:employee.id,asOf:'2026-10-28',clockDate:'2026-10-28'});
  result=await accountView('forecast_to=2026-11-11');const account=result.body.accounts.find(a=>a.code==='recreation');assert.equal(account.forecast.projected_accrual,'0.769231');assert.equal(account.forecast.available,'2.307692');
  assert.equal((await accountView('forecast_to=not-a-date')).status,422);
  assert.equal((await accountView('forecast_to=2099-01-01')).status,400);
 });
 test('one HR officer starts a balance schedule; jobs do not forecast, preserve proration, cap-stop and retries',async()=>{
  assert.equal((await jobs.runEmployeeJobs(pool,{user:user(hr),actor:hr,employeeId:employee.id})).results.length,0);
  const p=await jobs.prepareJobPlan(pool,{user:user(hr),actor:hr,employeeId:employee.id,data:{code:'recreation',first_post_end:'2026-10-14',payroll_anchor:'2026-10-14',temporary_start:'appointment',source_reference:'Signed synthetic payroll configuration',reason}});await jobs.approveJobPlan(pool,{user:user(hr),actor:hr,id:p.id,reason});
  await assert.rejects(jobs.runEmployeeJobs(pool,{user:user(hr),actor:hr,employeeId:employee.id,asOf:'2099-01-01'}),/future entitlement/);
  const run=()=>jobs.runEmployeeJobs(pool,{user:user(hr),actor:hr,employeeId:employee.id,asOf:'2026-10-28',clockDate:'2026-10-28'});await Promise.all([run(),run()]);assert.equal((await pool.query("SELECT count(*)::int AS n FROM hr_gov_job_posts WHERE code='recreation'")).rows[0].n,2);
  assert.equal((await l.loadContext(pool,employee.id)).entitlements.find(e=>e.code==='recreation').balance,'21.538461');
  const account=(await l.loadContext(pool,employee.id)).entitlements.find(e=>e.code==='recreation');await l.correctLedger(pool,{user:user(hr),actor:hr,employeeId:employee.id,data:{entitlement_id:account.id,amount:'38.461539',effective_date:'2026-10-28',event_key:randomUUID(),source_reference:'Synthetic cap reconciliation',reason}});await jobs.runEmployeeJobs(pool,{user:user(hr),actor:hr,employeeId:employee.id,asOf:'2026-11-11',clockDate:'2026-11-11'});assert.equal((await l.loadContext(pool,employee.id)).entitlements.find(e=>e.code==='recreation').balance,'60.000000');assert.equal((await pool.query('SELECT capped FROM hr_gov_job_posts ORDER BY event_date DESC LIMIT 1')).rows[0].capped,true);
 });
 test('approved replacement splits a payroll fortnight safely and retries create one posting',async()=>{
  await plan();
  const replacement=await l.createPolicy(pool,{user:user(hr),actor:hr,data:{label:'Approved payroll policy transition',effective_from:'2026-10-08',effective_to:'2027-12-31',rules:{...DEFAULT_RULES,recreation_annual_days:'26',recreation_cap_days:'90'},source_reference:'Signed replacement policy schedule',supersedes_policy_id:policy.id,authority_reference:'Signed replacement decision 2026/Payroll',reason}});
  await l.publishPolicy(pool,{user:user(certifier),actor:certifier,id:replacement.id,reason,expected_revision:1});
  const run=()=>jobs.runEmployeeJobs(pool,{user:user(hr),actor:hr,employeeId:employee.id,asOf:'2026-10-14',clockDate:'2026-10-14'});
  const posted=await run();assert.equal(posted.results[0].posts[0].amount,'0.884615');assert.equal(posted.results[0].posts[0].policy_segments.length,2);
  await run();assert.equal((await pool.query("SELECT count(*)::int AS n FROM hr_gov_job_posts WHERE code='recreation' AND event_kind='accrual'")).rows[0].n,1);
  assert.equal((await l.loadContext(pool,employee.id)).entitlements.find(e=>e.code==='recreation').balance,'20.884615');
  const account=(await l.loadContext(pool,employee.id)).entitlements.find(e=>e.code==='recreation');
  await l.correctLedger(pool,{user:user(hr),actor:hr,employeeId:employee.id,data:{entitlement_id:account.id,amount:'39.115385',effective_date:'2026-10-14',event_key:randomUUID(),source_reference:'Signed transition cap reconciliation',reason}});
  await jobs.runEmployeeJobs(pool,{user:user(hr),actor:hr,employeeId:employee.id,asOf:'2026-10-28',clockDate:'2026-10-28'});
  assert.equal((await l.loadContext(pool,employee.id)).entitlements.find(e=>e.code==='recreation').balance,'61.000000');
  const backdated=await l.createPolicy(pool,{user:user(hr),actor:hr,data:{label:'Backdated further replacement',effective_from:'2026-10-10',effective_to:'2027-12-31',rules:DEFAULT_RULES,source_reference:'Backdated signed replacement schedule',supersedes_policy_id:replacement.id,authority_reference:'Signed backdated replacement decision',reason}});
  await assert.rejects(l.publishPolicy(pool,{user:user(certifier),actor:certifier,id:backdated.id,reason,expected_revision:1}),/Balances or approved leave/);
 });
 test('extending policy coverage preserves completed leave and posted balances while pending leave can still finish',async()=>{
  const approved=await submit(application());await grant(approved.id);
  await plan();await jobs.runEmployeeJobs(pool,{user:user(hr),actor:hr,employeeId:employee.id,asOf:'2026-10-28',clockDate:'2026-10-28'});
  const pending=await submit(application('recreation','2026-11-09'));
  const before=(await pool.query('SELECT grant_snapshot,encode(final_pdf,\'hex\') AS pdf FROM hr_gov_requests WHERE id=$1',[approved.id])).rows[0];
  const posts=(await pool.query('SELECT * FROM hr_gov_job_posts ORDER BY id')).rows,ledger=(await pool.query('SELECT * FROM hr_gov_ledger ORDER BY id')).rows;
  await l.extendPolicy(pool,{user:user(hr),actor:hr,id:policy.id,data:{effective_to:'9999-12-31',expected_effective_to:'2027-12-31'}});
  assert.deepEqual((await pool.query('SELECT grant_snapshot,encode(final_pdf,\'hex\') AS pdf FROM hr_gov_requests WHERE id=$1',[approved.id])).rows[0],before);
  assert.deepEqual((await pool.query('SELECT * FROM hr_gov_job_posts ORDER BY id')).rows,posts);assert.deepEqual((await pool.query('SELECT * FROM hr_gov_ledger ORDER BY id')).rows,ledger);
  await grant(pending.id);assert.equal((await w.getRequest(pool,pending.id)).status,'approved');
 });
 test('employee policy summary recognises extended coverage beyond the original published end',async()=>{
  await pool.query('TRUNCATE hr_gov_policy_versions CASCADE');
  const expired=await l.createPolicy(pool,{user:user(hr),actor:hr,data:{label:'Original dated leave settings',effective_from:'2020-01-01',effective_to:'2020-12-31',rules:DEFAULT_RULES,reason}});
  await l.publishPolicy(pool,{user:user(hr),actor:hr,id:expired.id,reason});
  assert.equal((await call('/me')).body.policy,null);
  await l.extendPolicy(pool,{user:user(hr),actor:hr,id:expired.id,data:{expected_effective_to:'2020-12-31',effective_to:'9999-12-31'}});
  const summary=await call('/me');assert.equal(summary.status,200);assert.equal(summary.body.policy.id,expired.id);assert.equal(summary.body.policy.recreation_notice_days,14);
 });
 test('annual Medical/Special reset expires unused balances, grants once, resets exemption baseline and retains holds until resolved',async()=>{
  await plan('medical');await plan('special');const pending=await submit(application('medical','2026-11-02'));
  await assert.rejects(jobs.runEmployeeJobs(pool,{user:user(hr),actor:hr,employeeId:employee.id,asOf:'2027-01-01',clockDate:'2027-01-01'}),/Pending leave still holds/);
  await w.cancelRequest(pool,{user:user(owner),actor:owner,id:pending.id,reason});const run=()=>jobs.runEmployeeJobs(pool,{user:user(hr),actor:hr,employeeId:employee.id,asOf:'2027-01-01',clockDate:'2027-01-01'});await run();await run();
  const accounts=(await l.loadContext(pool,employee.id)).entitlements;assert.equal(accounts.find(e=>e.code==='medical'&&e.period_start==='2026-01-01').balance,'0.000000');assert.equal(accounts.find(e=>e.code==='medical'&&e.period_start==='2027-01-01').balance,'10.000000');assert.equal(accounts.find(e=>e.code==='special'&&e.period_start==='2027-01-01').balance,'3.000000');
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM hr_gov_job_posts WHERE event_kind='renewal'")).rows[0].n,2);
 });
 test('reviewed medical cutover history consumes exemptions and HTTP cannot omit its evidence route',async()=>{
  const history=[{start_date:'2026-09-01',end_date:'2026-09-01',uncertified:true},{start_date:'2026-09-03',end_date:'2026-09-03',uncertified:true},{start_date:'2026-09-07',end_date:'2026-09-07',uncertified:true}];
  await assert.rejects(configure(['medical'],history),/single annual pool/);
  const medical=(await l.loadContext(pool,employee.id)).entitlements.find(e=>e.code==='medical');
  await l.correctLedger(pool,{user:user(hr),actor:hr,employeeId:employee.id,data:{entitlement_id:medical.id,amount:'-3',effective_date:'2026-10-07',event_key:randomUUID(),source_reference:'Synthetic corrected cutover subtracts three prior medical days',reason}});
  await configure(['medical'],history);
  await assert.rejects(submit(application('medical')),/sick days without an MC for this service year are used/);
  const missing=application('medical');delete missing.medical_mode;assert.equal((await call('/preview',missing)).status,422);
  for(const mode of [undefined,'','not_applicable','unknown']) {
   const form=new FormData();for(const [key,value] of Object.entries({...application('medical'),medical_mode:mode}))if(value!==undefined)form.set(key,value);
   const session=await auth.createSession(owner.id),token=auth.buildTokenPayload(owner,session.tokenId,session.expiresAt);
   assert.equal((await fetch(base+'/api/hr/government/workflow/requests',{method:'POST',headers:{Authorization:`Bearer ${token}`},body:form})).status,422);
  }
 });
 test('medical reviewers see the charged service year, MC status and live holds without other application history',async()=>{
  await customRoute();
  const send=data=>w.submitRequest(pool,{user:user(owner),actor:owner,employeeId:employee.id,data,simpleApproval:true});
  const a=await send(application('medical','2026-11-02')),b=await send(application('medical','2026-11-04'));
  const list=await call('/requests?mode=queue&include_recorded=true&status=pending',null,hr);
  assert.equal(list.body.requests.find(r=>r.id===a.id).medical_mode,'exemption');
  const reviewer=officers.department.account;
  const view=await call(`/requests/${a.id}`,null,reviewer);assert.equal(view.status,200);
  const review=view.body.medical_review;assert.equal(review.periods.length,1);
  const period=review.periods[0];assert.equal(period.request_charge,'1.000000');assert.equal(period.request_held,'1.000000');assert.equal(period.other_held,'1.000000');
  assert.equal(period.tracking.period_start,'2026-01-01');assert.deepEqual(period.tracking.shared,{balance:'10.000000',held:'2.000000',available:'8.000000'});
  assert.equal(period.tracking.uncertified.pending_occasions,2);assert.equal(period.tracking.uncertified.remaining_occasions,1);assert.equal(period.request_occasion_included,true);
  assert.equal(period.tracking.history,undefined);assert.ok(!JSON.stringify(review).includes(b.id));assert.ok(!JSON.stringify(review).includes('2026-11-04'));
  const mine=await call('/me');assert.equal(mine.body.medical_tracking.uncertified.remaining_occasions,1);assert.equal(mine.body.medical_tracking.history,undefined);
  await decide(a.id,{certification_confirmed:true});
  const approved=(await call(`/requests/${a.id}`,null,reviewer)).body.medical_review.periods[0];
  assert.equal(approved.request_held,'0.000000');assert.equal(approved.other_held,'1.000000');
  assert.deepEqual(approved.tracking.shared,{balance:'9.000000',held:'1.000000',available:'8.000000'});
  assert.equal(approved.tracking.uncertified.approved_occasions,1);assert.equal(approved.tracking.uncertified.pending_occasions,1);assert.equal(approved.tracking.uncertified.remaining_occasions,1);
  await w.cancelRequest(pool,{user:user(owner),actor:owner,id:b.id,reason});
  const released=(await call(`/requests/${a.id}`,null,reviewer)).body.medical_review.periods[0];
  assert.equal(released.tracking.shared.available,'9.000000');assert.equal(released.tracking.uncertified.remaining_occasions,2);
  const certified=await w.submitRequest(pool,{user:user(owner),actor:owner,employeeId:employee.id,simpleApproval:true,
   data:{...application('medical','2026-11-06'),medical_mode:'certificate'},documents:[{file_name:'mc.pdf',content_type:'application/pdf',byte_size:5,sha256:'synthetic-mc',file_data:Buffer.from('%PDF-')}]});
  const withMc=await call(`/requests/${certified.id}`,null,reviewer);
  assert.equal(withMc.body.medical_mode,'certificate');assert.equal(withMc.body.documents.length,1);
  assert.equal(withMc.body.medical_review.periods[0].tracking.certified.pending_days,'1.000000');
  assert.equal(withMc.body.medical_review.periods[0].tracking.uncertified.remaining_occasions,2);
  assert.equal(withMc.body.medical_review.periods[0].request_occasion_included,false);
  assert.equal((await call('/requests?mode=queue&status=pending',null,hr)).body.requests.find(r=>r.id===certified.id).medical_mode,'certificate');
  const outsider=await account({hr_access:true});await nominateApprover(pool,outsider.id);assert.equal((await call(`/requests/${a.id}`,null,outsider)).status,404);
 });
 test('due runner requires published enabled plans, prorates the cutover, and records a system audit without duplicate postings',async()=>{
  const p=await jobs.prepareJobPlan(pool,{user:user(hr),actor:hr,employeeId:employee.id,data:{code:'recreation',first_post_end:'2026-10-07',payroll_anchor:'2026-10-07',temporary_start:'appointment',source_reference:'Signed synthetic payroll anchor and proration',reason}});
  assert.equal((await jobs.runDueGovernmentJobs(pool)).result.employees,0);
  await jobs.approveJobPlan(pool,{user:user(certifier),actor:certifier,id:p.id,reason});
  const first=await jobs.runDueGovernmentJobs(pool);assert.equal(first.acquired,true);assert.equal(first.result.changed,1);
  assert.equal((await pool.query("SELECT amount FROM hr_gov_job_posts WHERE event_kind='accrual'")).rows[0].amount,'0.384615');
  assert.equal((await jobs.runDueGovernmentJobs(pool)).result.changed,0);
  const entries=(await pool.query("SELECT actor_id,after FROM audit_log WHERE action='hr.gov.jobs.posted' AND entity_id=$1",[p.id])).rows;assert.equal(entries.length,1);assert.equal(entries[0].actor_id,null);assert.equal(entries[0].after.run_origin,'scheduler');
  await configure([]);assert.equal((await jobs.runDueGovernmentJobs(pool)).result.employees,0);
 });

 test('multipart submission validates actual file contents and reserves only server-owned charges for the signed-in employee',async()=>{
  const session=await auth.createSession(owner.id),token=auth.buildTokenPayload(owner,session.tokenId,session.expiresAt);
  async function upload(bytes,filename){const data=application('medical','2026-11-16'),form=new FormData();data.medical_mode='certificate';for(const [key,value] of Object.entries(data))form.set(key,value);form.set('charge','0');form.set('employee_id',officers.division.employee.id);form.set('status','approved');form.set('documents',new Blob([bytes],{type:'text/plain'}),filename);return fetch(base+'/api/hr/government/workflow/requests',{method:'POST',headers:{Authorization:`Bearer ${token}`},body:form});}
  assert.equal((await upload('<script>untrusted</script>','fake.pdf')).status,400);
  assert.equal((await l.loadContext(pool,employee.id)).entitlements.find(e=>e.code==='medical').held,'0');
  assert.equal((await upload(Buffer.alloc(5*1024*1024+1),'oversized.pdf')).status,413);
  const accepted=await upload('%PDF-1.7 synthetic certificate pending human review','synthetic.pdf');assert.equal(accepted.status,201);const result=await accepted.json(),view=await w.requestView(pool,user(owner),result.id);
  assert.equal(view.status,'pending');assert.equal(view.employee_id,employee.id);assert.equal(view.charge,'1.000000');assert.equal(view.documents.length,1);assert.equal(view.documents[0].content_type,'application/pdf');
  const assigned=await call(`/requests/${result.id}/documents/${view.documents[0].id}`,null,officers.division.account);assert.equal(assigned.status,200);
  const forbidden=await call(`/requests/${result.id}/documents/${view.documents[0].id}`,null,officers.department.account);assert.equal(forbidden.status,404);
  assert.equal((await call(`/requests/${result.id}/documents/${view.documents[0].id}`)).status,200);
 });

 test('submission proceeds alongside another office snapshot reader without a global exclusive write lock',async()=>{
  const officeReader=await pool.connect();let timer,submitted;
  try {
    await officeReader.query('BEGIN');await officeReader.query("SELECT pg_advisory_xact_lock_shared(hashtext('hr-approval-assignments'))");
    submitted=submit(application('special','2026-11-20'));
    const request=await Promise.race([submitted,new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error('Independent office snapshot reader blocked submission')),2000);})]);
    assert.equal((await w.getRequest(pool,request.id)).status,'pending');
  }finally{clearTimeout(timer);await officeReader.query('ROLLBACK');officeReader.release();await submitted;}
 });

});
