// Luồng demo end-to-end trên DB test riêng: đăng ký → đăng tin → ứng tuyển → duyệt → kết quả → đánh giá → admin
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import app from '../src/app.js';
import User from '../src/models/User.js';
import Category from '../src/models/Category.js';
import Job from '../src/models/Job.js';
import JobAlert from '../src/models/JobAlert.js';
import Message from '../src/models/Message.js';
import { alertsFor } from '../src/modules/alerts/alerts.routes.js';

process.env.NODE_ENV = 'test';
process.env.JWT_ACCESS_SECRET ||= 'test-secret';
let server, base;
const tokens = {};

const api = async (method, path, body, who) => {
  const res = await fetch(base + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(who && { Authorization: `Bearer ${tokens[who]}` }) },
    body: body && JSON.stringify(body),
  });
  return { status: res.status, body: res.status === 204 ? null : await res.json() };
};

const register = async (who, role) => {
  const email = `${who}@test.vn`;
  assert.equal((await api('POST', '/auth/register', { fullName: `Test ${who}`, email, password: 'Matkhau123', role })).status, 201);
  await User.updateOne({ email }, { emailVerified: true });
  const r = await api('POST', '/auth/login', { email, password: 'Matkhau123' });
  tokens[who] = r.body.data.accessToken;
  return r.body.data.user;
};

before(async () => {
  await mongoose.connect('mongodb://127.0.0.1:27017/student_marketplace_test');
  await mongoose.connection.dropDatabase();
  await Promise.all(mongoose.modelNames().map((m) => mongoose.model(m).syncIndexes()));
  await new Promise((r) => (server = app.listen(0, r)));
  base = `http://localhost:${server.address().port}/api/v1`;
});

after(async () => {
  server.close();
  await mongoose.disconnect();
});

test('luồng chính và các business rule quan trọng', async () => {
  const cat = await Category.create({ name: 'Phục vụ', slug: 'phuc-vu' });
  const emp = await register('emp', 'EMPLOYER');
  const s1 = await register('sv1', 'STUDENT');
  await register('sv2', 'STUDENT');
  await register('sv3', 'STUDENT');

  // BR-01, BR-03, BR-02
  assert.equal((await api('POST', '/auth/register', { fullName: 'X Y', email: 'EMP@test.vn', password: 'Matkhau123', role: 'STUDENT' })).status, 409);
  assert.equal((await api('POST', '/auth/register', { fullName: 'X Y', email: 'a@test.vn', password: 'Matkhau123', role: 'ADMIN' })).status, 400);
  assert.equal((await api('POST', '/auth/register', { fullName: 'X Y', email: 'b@test.vn', password: 'abcdefgh', role: 'STUDENT' })).status, 400);
  assert.equal((await api('POST', '/auth/login', { email: 'emp@test.vn', password: 'sai123456' })).status, 401);

  // Frontend đọc giới hạn gói từ API, không tự ghi số
  assert.deepEqual((await api('GET', '/plans')).body.meta.tiers, { free: { quota: 3, days: 14 }, premium: { quota: 20, days: 30 } });
  assert.equal((await api('GET', '/employers/me/stats', null, 'emp')).body.data.tiers.free.quota, 3);

  const jobBody = {
    title: 'Nhân viên phục vụ ca tối', description: 'Phục vụ khách, dọn bàn, hỗ trợ quầy pha chế. Môi trường thân thiện, có đào tạo.',
    categoryId: String(cat._id), city: 'TP.HCM', district: 'Quận 1', salaryType: 'HOURLY', salaryMin: 25000, salaryMax: 30000,
    startDate: new Date().toISOString(), slots: 2,
  };
  // BR-11: chưa có hồ sơ công ty
  assert.equal((await api('POST', '/jobs', jobBody, 'emp')).body.error.code, 'COMPANY_PROFILE_REQUIRED');
  assert.equal((await api('PUT', '/employers/me', { name: 'Quán Test', address: '1 Lê Lợi', phone: '0901234567', city: 'TP.HCM' }, 'emp')).status, 200);
  // BR-14, quyền
  assert.equal((await api('POST', '/jobs', { ...jobBody, salaryMin: 50000 }, 'emp')).status, 400);
  assert.equal((await api('POST', '/jobs', jobBody, 'sv1')).status, 403);
  const job = (await api('POST', '/jobs', jobBody, 'emp')).body.data.job;
  // BR-15: Free tối đa 3 tin OPEN
  await api('POST', '/jobs', jobBody, 'emp');
  await api('POST', '/jobs', jobBody, 'emp');
  assert.equal((await api('POST', '/jobs', jobBody, 'emp')).body.error.code, 'QUOTA_EXCEEDED');

  // Trang chủ: nhà tuyển dụng đang tuyển, số tin theo khu vực
  const hiringRow = (await api('GET', '/employers/hiring')).body.data[0];
  assert.deepEqual([String(hiringRow._id), hiringRow.jobs], [String(emp._id), 3]);
  const loc = (await api('GET', '/jobs/locations')).body.data.find((l) => l.city === jobBody.city);
  assert.equal(loc.total, 3);

  // Email việc mới: gửi cho người có ít nhất một ca của tin không trùng giờ học; gửi lại cùng email chỉ cập nhật lịch
  assert.equal((await api('POST', '/job-alerts', { email: 'bad' })).status, 400);
  await api('POST', '/job-alerts', { email: 'Ban@test.vn', busySlots: [0] });
  await api('POST', '/job-alerts', { email: 'ban@test.vn', busySlots: [0, 3] });
  await api('POST', '/job-alerts', { email: 'ranh@test.vn', busySlots: [] });
  assert.equal(await JobAlert.countDocuments(), 2);
  const to = async (job) => (await alertsFor(job)).map((a) => a.email).sort();
  // Chưa bấm link xác nhận trong email thì chưa nhận thông báo
  assert.deepEqual(await to({}), []);
  const post = (action, token) => fetch(`${base}/job-alerts/${action}`, { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: `token=${token}` });
  const confirm = async (email) => post('confirm', (await JobAlert.findOne({ email })).token);
  // Mở link (GET) chỉ hiện nút, chưa xác nhận — bộ quét link trong hộp thư không tự bật được
  assert.equal((await fetch(`${base}/job-alerts/confirm?token=${(await JobAlert.findOne({ email: 'ban@test.vn' })).token}`)).status, 200);
  assert.deepEqual(await to({}), []);
  await confirm('ban@test.vn');
  await confirm('ranh@test.vn');
  // Người khác gửi lịch mới cho email đã xác nhận: chưa xác nhận thì lịch cũ giữ nguyên
  await api('POST', '/job-alerts', { email: 'ban@test.vn', busySlots: [] });
  assert.deepEqual(await to({ shifts: [0, 3] }), ['ranh@test.vn']);
  assert.deepEqual(await to({ shifts: [0, 6] }), ['ban@test.vn', 'ranh@test.vn']);
  assert.deepEqual(await to({}), ['ban@test.vn', 'ranh@test.vn']);
  const { token } = await JobAlert.findOne({ email: 'ranh@test.vn' });
  const off = await post('unsubscribe', token);
  assert.equal(off.status, 303);
  assert.equal(await JobAlert.exists({ email: 'ranh@test.vn' }), null);

  // Khoảng lương phổ biến theo ngành (3 tin cùng 25k–30k/giờ)
  const catRow = (await api('GET', '/categories')).body.data.find((c) => c.slug === 'phuc-vu');
  assert.deepEqual([catRow.jobCount, catRow.pay], [3, { salaryType: 'HOURLY', salaryMin: 25000, salaryMax: 30000 }]);

  // Tìm kiếm không dấu
  const found = await api('GET', '/jobs?q=phuc vu');
  assert.equal(found.body.meta.total, 3);

  // BR-10: chưa có CV
  assert.equal((await api('POST', `/jobs/${job._id}/applications`, {}, 'sv1')).body.error.code, 'CV_REQUIRED');
  await User.updateMany({ role: 'STUDENT' }, { 'student.cv': { url: '/cv.pdf', fileName: 'cv.pdf', uploadedAt: new Date() } });
  // Có CV nhưng chưa có SĐT
  assert.equal((await api('POST', `/jobs/${job._id}/applications`, {}, 'sv1')).body.error.code, 'PHONE_REQUIRED');
  await User.updateMany({ role: 'STUDENT' }, { phone: '0912345678' });
  const a1 = (await api('POST', `/jobs/${job._id}/applications`, { coverLetter: 'Em làm được' }, 'sv1')).body.data.application;
  const a2 = (await api('POST', `/jobs/${job._id}/applications`, {}, 'sv2')).body.data.application;
  const a3 = (await api('POST', `/jobs/${job._id}/applications`, {}, 'sv3')).body.data.application;
  // BR-24
  assert.equal((await api('POST', `/jobs/${job._id}/applications`, {}, 'sv1')).body.error.code, 'ALREADY_APPLIED');
  // Đơn của tôi kèm logo hiện tại của công ty (chưa có logo → null, frontend hiện chữ cái đầu)
  assert.equal((await api('GET', '/students/me/applications', null, 'sv1')).body.data[0].companyLogoUrl, null);
  // Thông báo cho Employer
  assert.equal((await api('GET', '/notifications/unread-count', null, 'emp')).body.data.count, 3);

  // BR-12: chưa ACCEPTED thì chưa thấy liên hệ
  assert.equal((await api('GET', `/applications/${a1._id}`, null, 'sv1')).body.data.employer.phone, undefined);
  // FR-MSG-01: hai bên của đơn nhắn tin; người ngoài 403; chỉ báo 1 thông báo khi bên kia chưa đọc; mở chat = đã đọc
  const msgPath = `/applications/${a1._id}/messages`;
  assert.equal((await api('POST', msgPath, { text: '  ' }, 'sv1')).status, 400);
  // BR-47: sinh viên chờ nhà tuyển dụng nhắn trước
  assert.deepEqual((({ canSend, waitEmployer }) => [canSend, waitEmployer])((await api('GET', msgPath, null, 'sv1')).body.meta), [false, true]);
  assert.equal((await api('POST', msgPath, { text: 'Em chào anh/chị' }, 'sv1')).body.error.code, 'WAIT_EMPLOYER');
  assert.equal((await api('POST', msgPath, { text: 'Chào em' }, 'emp')).status, 201);
  assert.equal((await api('GET', '/notifications/unread-count', null, 'sv1')).body.data.count, 1);
  assert.equal((await api('POST', msgPath, { text: 'Em chào anh/chị' }, 'sv1')).status, 201);
  await api('POST', msgPath, { text: 'Em đi làm được từ thứ 2' }, 'sv1');
  assert.equal((await api('POST', msgPath, { text: 'Chen ngang' }, 'sv2')).status, 403);
  assert.equal((await api('GET', msgPath, null, 'sv2')).status, 403);
  assert.equal((await api('GET', '/notifications/unread-count', null, 'emp')).body.data.count, 4);
  const thread = (await api('GET', msgPath, null, 'emp')).body;
  assert.deepEqual([thread.data.map((m) => m.text), thread.meta.canSend], [['Chào em', 'Em chào anh/chị', 'Em đi làm được từ thứ 2'], true]);
  assert.equal(String((await api('GET', msgPath, null, 'sv1')).body.meta.seenId), String(thread.data[2]._id));
  await api('POST', msgPath, { text: 'Ok em' }, 'emp');
  assert.deepEqual((await api('GET', `${msgPath}?after=${thread.data[2].createdAt}`, null, 'sv1')).body.data.map((m) => m.text), ['Ok em']);
  // Lần hỏi định kỳ không có tin mới: trả rỗng, không tính lại "Đã xem" khi không xin (?seen=1)
  const last = (await api('GET', msgPath, null, 'sv1')).body.data.at(-1);
  const idle = (await api('GET', `${msgPath}?after=${last.createdAt}&started=1`, null, 'sv1')).body;
  assert.deepEqual([idle.data, idle.meta.seenId, idle.meta.canSend], [[], undefined, true]);
  // 50 tin gần nhất + hasMore; ?before tải tin cũ hơn
  const t0 = Date.parse(last.createdAt) + 1000;
  await Message.insertMany(Array.from({ length: 55 }, (_, i) => ({ applicationId: a1._id, senderId: emp._id, text: `Tin ${i}`, createdAt: new Date(t0 + i * 1000) })));
  const page1 = (await api('GET', msgPath, null, 'sv1')).body;
  assert.deepEqual([page1.data.length, page1.meta.hasMore, page1.data.at(-1).text], [50, true, 'Tin 54']);
  const page2 = (await api('GET', `${msgPath}?before=${page1.data[0].createdAt}`, null, 'sv1')).body;
  assert.deepEqual([page2.data.length, page2.meta.hasMore, page2.data[0].text], [9, false, 'Chào em']);
  await Message.deleteMany({ applicationId: a1._id, text: /^Tin \d+$/ });

  // BR-26/27: nhận 2/2 → FILLED, đơn còn lại REJECTED
  await api('PATCH', `/applications/${a1._id}/accept`, { employerNote: 'Đến lúc 17h' }, 'emp');
  const acc2 = await api('PATCH', `/applications/${a2._id}/accept`, {}, 'emp');
  assert.equal(acc2.body.data.jobStatus, 'FILLED');
  assert.equal((await api('GET', `/applications/${a3._id}`, null, 'sv3')).body.data.application.status, 'REJECTED');
  assert.equal((await api('GET', `/applications/${a1._id}`, null, 'sv1')).body.data.employer.phone, '0901234567');
  // Job FILLED không còn trong tìm kiếm
  assert.equal((await api('GET', '/jobs')).body.meta.total, 2);

  // BR-29/30: kết quả công việc → Job COMPLETED khi hết đơn ACCEPTED
  assert.equal((await api('PATCH', `/applications/${a2._id}/result`, { result: 'NOT_COMPLETED' }, 'emp')).status, 400);
  // Chưa qua ngày làm đầu tiên (tin bắt đầu hôm nay) → chưa xác nhận được; lùi ngày bắt đầu 7 ngày để coi như đã đi làm
  assert.equal((await api('PATCH', `/applications/${a1._id}/result`, { result: 'COMPLETED' }, 'emp')).body.error.code, 'JOB_NOT_STARTED');
  await Job.updateOne({ _id: job._id }, { startDate: new Date(Date.now() - 7 * 86400_000) });
  await api('PATCH', `/applications/${a1._id}/result`, { result: 'COMPLETED' }, 'emp');
  await api('PATCH', `/applications/${a2._id}/result`, { result: 'NOT_COMPLETED', reason: 'Không đến' }, 'emp');
  assert.equal((await Job.findById(job._id)).status, 'COMPLETED');
  // BR-46: đơn đã kết thúc thì chỉ xem lại tin nhắn
  assert.equal((await api('POST', msgPath, { text: 'Cảm ơn' }, 'sv1')).body.error.code, 'CHAT_CLOSED');
  assert.equal((await api('GET', msgPath, null, 'sv1')).body.meta.canSend, false);

  // FR-REV-01 AC1/AC2: 5★ và 3★ → 4.0
  await api('POST', `/applications/${a1._id}/reviews`, { rating: 5, comment: 'Tốt' }, 'sv1');
  assert.equal((await api('POST', `/applications/${a1._id}/reviews`, { rating: 5 }, 'sv1')).body.error.code, 'ALREADY_REVIEWED');
  await api('POST', `/applications/${a2._id}/reviews`, { rating: 3 }, 'sv2');
  const empReviews = (await api('GET', `/users/${emp._id}/reviews`)).body.meta;
  // Đánh giá về sinh viên: người chấm hiện theo tên công ty, kèm tên việc
  await api('POST', `/applications/${a1._id}/reviews`, { rating: 4, comment: 'Chăm chỉ' }, 'emp');
  const stuRev = (await api('GET', `/users/${s1._id}/reviews`)).body;
  assert.deepEqual([stuRev.meta.ratingAvg, stuRev.data[0].reviewerId.employer.company.name, stuRev.data[0].jobId.title], [4, 'Quán Test', job.title]);
  assert.deepEqual([empReviews.ratingAvg, empReviews.ratingCount], [4, 2]);
  // Đánh giá gần đây ở trang chủ: chỉ câu có nội dung, kèm tên việc; điểm trung bình tính trên mọi đánh giá của sinh viên
  const recent = (await api('GET', '/reviews/recent')).body;
  assert.deepEqual([recent.data.length, recent.data[0].jobId.title, recent.meta.ratingCount, recent.meta.ratingAvg], [1, job.title, 2, 4]);

  // Chỉ Admin quản lý danh mục
  await User.create({ email: 'admin@test.vn', passwordHash: await (await import('bcryptjs')).default.hash('Matkhau123', 10), role: 'ADMIN', fullName: 'Admin', emailVerified: true });
  tokens.admin = (await api('POST', '/auth/login', { email: 'admin@test.vn', password: 'Matkhau123' })).body.data.accessToken;
  assert.equal((await api('GET', '/admin/categories', null, 'emp')).status, 403);
  assert.equal((await api('GET', '/admin/categories', null, 'admin')).status, 200);

  // FR-PRO-04: trang công khai có điểm + nhận xét; FR-ADM-06: ẩn đánh giá 3★ → điểm còn 5.0
  assert.deepEqual((({ ratingAvg, ratingCount }) => [ratingAvg, ratingCount])((await api('GET', `/employers/${emp._id}`)).body.data.employer), [4, 2]);
  const r3 = (await api('GET', '/admin/reviews?rating=3', null, 'admin')).body.data[0];
  await api('PATCH', `/admin/reviews/${r3._id}/hide`, { reason: 'Sai sự thật' }, 'admin');
  const pub = (await api('GET', `/employers/${emp._id}`)).body;
  assert.deepEqual([pub.data.employer.ratingAvg, pub.data.employer.ratingCount, pub.meta.total], [5, 1, 1]);

  // FR-RPT-01: không tự báo cáo mình, không báo cáo trùng khi chưa xử lý
  assert.equal((await api('POST', '/reports', { targetType: 'USER', targetId: s1._id, reason: 'OTHER' }, 'sv1')).status, 400);
  const rep = (await api('POST', '/reports', { targetType: 'JOB', targetId: job._id, reason: 'SCAM' }, 'sv3')).body.data.report;
  assert.equal((await api('POST', '/reports', { targetType: 'JOB', targetId: job._id, reason: 'OTHER' }, 'sv3')).body.error.code, 'ALREADY_REPORTED');

  // FR-ADM-01
  assert.equal((await api('GET', '/admin/dashboard', null, 'emp')).status, 403);
  const dash = (await api('GET', '/admin/dashboard', null, 'admin')).body.data;
  assert.deepEqual([dash.openReports, dash.users.STUDENT, dash.users.EMPLOYER, dash.revenueByMonth.length], [1, 3, 1, 12]);

  // FR-ADM-05: V3 → khóa, request kế tiếp bị chặn (BR-06), có thông báo + vi phạm; xử lý lại → 409
  await api('PATCH', `/admin/reports/${rep._id}/resolve`, { decision: 'V3', note: 'Lừa đảo' }, 'admin');
  assert.equal((await api('PATCH', `/admin/reports/${rep._id}/resolve`, { decision: 'V1', note: 'x' }, 'admin')).body.error.code, 'ALREADY_RESOLVED');
  assert.equal((await api('GET', '/employers/me', null, 'emp')).body.error.code, 'ACCOUNT_LOCKED');
  assert.equal((await api('GET', `/employers/${emp._id}`)).status, 404);
});

// FR-AUTH-08: không có ID token thật của Google nên chỉ kiểm tra các nhánh từ chối
test('đăng nhập Google: từ chối token sai, tài khoản không mật khẩu không đổi mật khẩu được', async () => {
  process.env.GOOGLE_CLIENT_ID ||= 'test-client.apps.googleusercontent.com';
  assert.equal((await api('POST', '/auth/google', {})).status, 400);
  const bad = await api('POST', '/auth/google', { credential: 'khong-phai-jwt', role: 'STUDENT' });
  assert.equal(bad.status, 401);
  assert.equal(bad.body.error.code, 'GOOGLE_INVALID');

  // Tài khoản tạo qua Google không có passwordHash: đổi mật khẩu báo 400 thay vì 500, đăng nhập bằng mật khẩu báo 401
  await User.create({ fullName: 'Google User', email: 'gg@test.vn', role: 'STUDENT', emailVerified: true, student: { skills: [], savedJobIds: [] } });
  const login = await api('POST', '/auth/login', { email: 'gg@test.vn', password: 'Matkhau123' });
  assert.equal(login.status, 401);
  const u = await User.findOne({ email: 'gg@test.vn' });
  const { default: jwt } = await import('jsonwebtoken');
  tokens.gg = jwt.sign({ sub: u.id, role: 'STUDENT' }, process.env.JWT_ACCESS_SECRET, { expiresIn: '15m' });
  const cp = await api('PUT', '/auth/change-password', { currentPassword: 'x', newPassword: 'Matkhau456' }, 'gg');
  assert.equal(cp.status, 400);
  assert.equal(cp.body.error.code, 'NO_PASSWORD');
});
