import { Router } from 'express';
import { z } from 'zod';
import mongoose from 'mongoose';
import User from '../../models/User.js';
import Job from '../../models/Job.js';
import Token from '../../models/Token.js';
import Plan from '../../models/Plan.js';
import Review from '../../models/Review.js';
import Report from '../../models/Report.js';
import Payment from '../../models/Payment.js';
import Violation from '../../models/Violation.js';
import Application from '../../models/Application.js';
import Category from '../../models/Category.js';
import AppError from '../../utils/AppError.js';
import { ok, paging, oid, escapeRegex, slugify, DAY, VN_OFFSET, vnDay } from '../../utils/http.js';
import AuditLog from '../../models/AuditLog.js';
import { validate } from '../../middlewares/validate.js';
import { authenticate, authorize } from '../../middlewares/auth.js';
import { notify } from '../../utils/notify.js';
import { recomputeRating } from '../../utils/rating.js';
import { rawFile, saveUpload, removeUpload } from '../../utils/files.js';
import { quotaOf, rejectPending, visibleMatch, completeIfDone } from '../jobs/jobs.service.js';
import { extendPremium, settle } from '../payments/payments.service.js';
import { ABUSE_LIMIT } from '../reports/reports.routes.js';

const router = Router();
router.use('/admin', authenticate, authorize('ADMIN'));

const reason = z.object({ reason: z.string().trim().min(1, 'Vui lòng nhập lý do').max(500) });
const audit = (req, action, targetType, targetId, detail) => AuditLog.create({ actorId: req.user._id, action, targetType, targetId, detail });
const list = async (Model, filter, q, sort = '-createdAt', populate) => {
  const { page, limit, skip } = paging(q);
  let query = Model.find(filter).sort(sort).skip(skip).limit(limit);
  if (populate) query = query.populate(...populate);
  const [items, total] = await Promise.all([query, Model.countDocuments(filter)]);
  return [items, { page, limit, total }];
};

// API-51: 6 chỉ số FR-ADM-01
router.get('/admin/dashboard', async (req, res) => {
  // API-51: ?from=YYYY-MM-DD&to=YYYY-MM-DD (giờ VN) cho số đơn/tỉ lệ nhận; mặc định 30 ngày gần nhất
  const isDay = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s || '') && !Number.isNaN(Date.parse(s));
  const { from, to } = req.query;
  const range = { $gte: isDay(from) ? new Date(Date.parse(from) - VN_OFFSET) : new Date(Date.now() - 30 * DAY), ...(isDay(to) && { $lt: new Date(Date.parse(to) + DAY - VN_OFFSET) }) };
  // T-04: 12 tháng tính theo lịch Việt Nam, khớp với $dateToString timezone +07:00
  const [y, m] = vnDay().split('-').map(Number);
  const monthStart = (i) => new Date(Date.UTC(y, m - 12 + i, 1));
  const since12m = new Date(+monthStart(0) - VN_OFFSET);
  const [users, openJobs, apps30, accepted30, openReports, revenue] = await Promise.all([
    User.aggregate([{ $group: { _id: '$role', n: { $sum: 1 } } }]),
    Job.countDocuments(await visibleMatch()),
    Application.countDocuments({ createdAt: range }),
    Application.countDocuments({ createdAt: range, status: { $in: ['ACCEPTED', 'COMPLETED', 'NOT_COMPLETED'] } }),
    Report.countDocuments({ status: 'OPEN' }),
    Payment.aggregate([
      { $match: { status: 'SUCCESS', paidAt: { $gte: since12m } } },
      { $group: { _id: { $dateToString: { format: '%Y-%m', date: '$paidAt', timezone: '+07:00' } }, total: { $sum: '$amount' }, count: { $sum: 1 } } },
      { $sort: { _id: 1 } },
    ]),
  ]);
  const months = Array.from({ length: 12 }, (_, i) => {
    const key = monthStart(i).toISOString().slice(0, 7);
    const r = revenue.find((x) => x._id === key);
    return { month: key, total: r?.total || 0, count: r?.count || 0 };
  });
  ok(res, {
    users: Object.fromEntries(users.map((u) => [u._id, u.n])),
    openJobs,
    applications30d: apps30,
    acceptRate: apps30 ? Math.round((accepted30 / apps30) * 1000) / 10 : 0,
    openReports,
    revenueByMonth: months,
  });
});

// API-52
router.get('/admin/users', async (req, res) => {
  const { q, role, status } = req.query;
  const filter = {
    ...(role && { role }), ...(status && { status }),
    ...(q && { $or: [{ email: { $regex: escapeRegex(q), $options: 'i' } }, { fullName: { $regex: escapeRegex(q), $options: 'i' } }] }),
  };
  const [items, meta] = await list(User, filter, req.query);
  ok(res, items.map((u) => u.toPublic()), meta);
});

// Khóa tài khoản (API-53): BR-06 thu hồi phiên, BR-38 mất Premium còn lại,
// tin OPEN của Employer → CLOSED, đơn PENDING → REJECTED (BR-28)
const lockUser = async (u, why, adminId, session) => {
  u.status = 'LOCKED';
  u.lockReason = why.slice(0, 500); // V3 ghép tiền tố vào ghi chú ≤ 500 ký tự, cắt để không vượt maxlength của User
  if (u.employer?.premiumUntil) u.set('employer.premiumUntil', null);
  await u.save({ session });
  await Token.updateMany({ userId: u._id, type: 'REFRESH', revokedAt: null }, { revokedAt: new Date() }, { session });
  if (u.role === 'STUDENT') {
    // Employer không nhận được ứng viên đã bị khóa
    const pending = await Application.find({ studentId: u._id, status: 'PENDING' }).session(session);
    await Application.updateMany({ _id: { $in: pending.map((a) => a._id) } },
      { status: 'REJECTED', rejectReason: 'Tài khoản ứng viên đã bị khóa', $push: { statusHistory: { status: 'REJECTED', at: new Date(), by: adminId } } }, { session });
    return;
  }
  if (u.role !== 'EMPLOYER') return;
  await Job.updateMany({ employerId: u._id }, { $unset: { featuredUntil: 1 } }, { session });
  // Sinh viên đã được nhận cần biết để tự cân nhắc (thường khóa vì lừa đảo — V3)
  for (const a of await Application.find({ employerId: u._id, status: 'ACCEPTED' }).session(session))
    await notify(a.studentId, 'VIOLATION', 'Nhà tuyển dụng đã bị khóa', `"${a.jobSnapshot?.title || 'Công việc'}": nhà tuyển dụng đã bị khóa tài khoản do vi phạm. Hãy cẩn trọng trước khi tiếp tục đi làm.`, `/student/applications/${a._id}`, session);
  for (const job of await Job.find({ employerId: u._id, status: 'OPEN', deletedAt: null }).session(session)) {
    job.status = 'CLOSED';
    await job.save({ session });
    await rejectPending(job, 'Nhà tuyển dụng đã bị khóa tài khoản', adminId, session);
  }
};

// API-53: BR-07
router.patch('/admin/users/:id/lock', validate(reason), async (req, res) => {
  const u = await User.findById(oid(req.params.id));
  if (!u) throw new AppError(404, 'NOT_FOUND', 'Không tìm thấy user');
  if (u.role === 'ADMIN') throw new AppError(403, 'CANNOT_LOCK_ADMIN', 'Không thể khóa tài khoản Admin');
  await mongoose.connection.transaction((session) => lockUser(u, req.body.reason, req.user._id, session));
  await audit(req, 'USER_LOCK', 'USER', u._id, { reason: req.body.reason });
  ok(res, u.toPublic());
});

// API-54
router.patch('/admin/users/:id/unlock', async (req, res) => {
  const u = await User.findByIdAndUpdate(oid(req.params.id), { status: 'ACTIVE', $unset: { lockReason: 1 } }, { returnDocument: 'after' });
  if (!u) throw new AppError(404, 'NOT_FOUND', 'Không tìm thấy user');
  await audit(req, 'USER_UNLOCK', 'USER', u._id);
  ok(res, u.toPublic());
});

// API-55
router.get('/admin/jobs', async (req, res) => {
  const { q, status, employerId } = req.query;
  const filter = { deletedAt: null, ...(status && { status }), ...(employerId && { employerId: oid(employerId) }), ...(q && { title: { $regex: escapeRegex(q), $options: 'i' } }) };
  const [items, meta] = await list(Job, filter, req.query);
  ok(res, items, meta);
});

// API-56: BR-20, BR-28 — tin biến mất khỏi tìm kiếm, đơn PENDING bị từ chối; Employer không tự mở lại (reopen chỉ nhận CLOSED)
const hideJob = async (job, why, adminId, session) => {
  if (job.status === 'HIDDEN') throw new AppError(409, 'INVALID_STATUS', 'Tin đã bị ẩn');
  job.hiddenFromStatus = job.status;
  job.status = 'HIDDEN';
  job.hiddenReason = why;
  await job.save({ session });
  await rejectPending(job, 'Tin đã bị quản trị viên ẩn', adminId, session);
};

router.patch('/admin/jobs/:id/hide', validate(reason), async (req, res) => {
  const job = await Job.findById(oid(req.params.id));
  if (!job) throw new AppError(404, 'NOT_FOUND', 'Không tìm thấy tin');
  await mongoose.connection.transaction(async (session) => {
    await hideJob(job, req.body.reason, req.user._id, session);
    await notify(job.employerId, 'VIOLATION', 'Tin tuyển dụng bị ẩn', `"${job.title}": ${req.body.reason}`, '/employer/jobs', session);
  });
  await audit(req, 'JOB_HIDE', 'JOB', job._id, { reason: req.body.reason });
  ok(res, job);
});

// API-57: quay về trạng thái trước khi ẩn
router.patch('/admin/jobs/:id/unhide', async (req, res) => {
  const job = await Job.findOne({ _id: oid(req.params.id), status: 'HIDDEN' });
  if (!job) throw new AppError(409, 'INVALID_STATUS', 'Tin không ở trạng thái ẩn');
  job.status = job.hiddenFromStatus || 'CLOSED';
  // BR-15: hiện lại thành OPEN chỉ khi Employer còn hạn mức, không thì về CLOSED để họ tự mở lại sau
  if (job.status === 'OPEN') {
    const q = await quotaOf(await User.findById(job.employerId));
    if (q.used >= q.limit) job.status = 'CLOSED';
  }
  job.hiddenReason = undefined;
  await job.save();
  // T-01(b): kết quả đã được xác nhận hết trong lúc tin bị ẩn
  if (await completeIfDone(job._id)) job.status = 'COMPLETED';
  await audit(req, 'JOB_UNHIDE', 'JOB', job._id);
  ok(res, job);
});

// Danh mục (cả đang ẩn) cho trang quản trị
router.get('/admin/categories', async (req, res) => {
  const [cats, counts] = await Promise.all([
    Category.find().sort('name'),
    Job.aggregate([{ $match: { deletedAt: null } }, { $group: { _id: '$categoryId', n: { $sum: 1 } } }]),
  ]);
  const byId = Object.fromEntries(counts.map((c) => [c._id, c.n]));
  ok(res, cats.map((c) => ({ ...c.toObject(), jobCount: byId[c._id] || 0 })));
});

const categoryName = z.string().trim().min(2, 'Tên 2–60 ký tự').max(60, 'Tên 2–60 ký tự');
const dupCategory = (e) => {
  if (e.code === 11000) throw new AppError(409, 'CATEGORY_EXISTS', 'Tên danh mục đã tồn tại');
  throw e;
};

// API-58
router.post('/admin/categories', validate(z.object({ name: categoryName })), async (req, res) => {
  const c = await Category.create({ name: req.body.name, slug: slugify(req.body.name) }).catch(dupCategory);
  await audit(req, 'CATEGORY_CREATE', 'CATEGORY', c._id, req.body);
  ok(res, c, null, 201);
});

// API-59: BR-40 chỉ ẩn, không xóa
router.put('/admin/categories/:id', validate(z.object({ name: categoryName.optional(), isActive: z.boolean().optional() })), async (req, res) => {
  const update = { ...req.body, ...(req.body.name && { slug: slugify(req.body.name) }) };
  const c = await Category.findByIdAndUpdate(oid(req.params.id), update, { returnDocument: 'after', runValidators: true }).catch(dupCategory);
  if (!c) throw new AppError(404, 'NOT_FOUND', 'Không tìm thấy danh mục');
  await audit(req, 'CATEGORY_UPDATE', 'CATEGORY', c._id, req.body);
  ok(res, c);
});

router.post('/admin/categories/:id/image', rawFile(2), async (req, res) => {
  const imageUrl = await saveUpload(req.body, 'categories', ['jpg', 'png']);
  const old = await Category.findByIdAndUpdate(oid(req.params.id), { imageUrl });
  if (!old) throw new AppError(404, 'NOT_FOUND', 'Không tìm thấy danh mục');
  await removeUpload(old.imageUrl);
  await audit(req, 'CATEGORY_IMAGE', 'CATEGORY', old._id, { imageUrl });
  ok(res, { ...old.toObject(), imageUrl });
});

// API-60: kèm thông tin đối tượng bị báo cáo
router.get('/admin/reports', async (req, res) => {
  const { status, targetType } = req.query;
  const filter = { ...(status && { status }), ...(targetType && { targetType }) };
  const [items, meta] = await list(Report, filter, req.query, '-createdAt', ['reporterId', 'fullName email']);
  const idsOf = (t) => items.filter((r) => r.targetType === t).map((r) => r.targetId);
  const [jobs, users, reviews, abuse] = await Promise.all([
    Job.find({ _id: { $in: idsOf('JOB') } }).select('title status employerId companySnapshot'),
    User.find({ _id: { $in: idsOf('USER') } }).select('fullName email role status'),
    // Khiếu nại đánh giá: kèm người chấm, người bị chấm, tên việc; Admin mở tin nhắn của đơn bằng applicationId
    Review.find({ _id: { $in: idsOf('REVIEW') } }).populate('reviewerId revieweeId', 'fullName role employer.company.name').populate('jobId', 'title'),
    // BR-49: số báo cáo trước đây của người gửi bị xác định là sai
    Report.aggregate([
      { $match: { reporterId: { $in: [...new Set(items.map((r) => String(r.reporterId?._id || r.reporterId)))].map((id) => new mongoose.Types.ObjectId(id)) }, 'resolution.abusive': true } },
      { $group: { _id: '$reporterId', n: { $sum: 1 } } },
    ]),
  ]);
  const byId = Object.fromEntries([...jobs, ...users, ...reviews].map((x) => [x._id, x]));
  const falseOf = Object.fromEntries(abuse.map((a) => [a._id, a.n]));
  // TB-04: số lần vi phạm của người chịu trách nhiệm (chủ tin, user bị báo cáo, người viết đánh giá) để Admin quyết V3 khi tái phạm
  const offenderOf = (r) => String(
    r.targetType === 'JOB' ? byId[r.targetId]?.employerId || '' : r.targetType === 'REVIEW' ? byId[r.targetId]?.reviewerId?._id || '' : r.targetId,
  );
  const counts = await Violation.aggregate([
    { $match: { userId: { $in: [...new Set(items.map(offenderOf).filter(Boolean))].map((id) => new mongoose.Types.ObjectId(id)) } } },
    { $group: { _id: '$userId', n: { $sum: 1 } } },
  ]);
  const vio = Object.fromEntries(counts.map((c) => [c._id, c.n]));
  ok(res, items.map((r) => ({ ...r.toObject(), target: byId[r.targetId] || null, violationCount: vio[offenderOf(r)] || 0, reporterFalseCount: falseOf[r.reporterId?._id] || 0 })), meta);
});

// API-61: DISMISS | V1 cảnh cáo | V2 ẩn nội dung | V3 khóa tài khoản.
// Khiếu nại đánh giá (BR-48): kết luận khác DISMISS = ẩn đánh giá + tính lại điểm, người vi phạm là người viết đánh giá.
// abusive (chỉ đi với DISMISS, BR-49): báo cáo sai / cố ý lạm dụng → ghi vào lịch sử người báo cáo
router.patch('/admin/reports/:id/resolve',
  validate(z.object({ decision: z.enum(['DISMISS', 'V1', 'V2', 'V3']), note: z.string().trim().min(1, 'Vui lòng ghi chú kết luận').max(500), abusive: z.boolean().optional() })
    .refine((b) => !b.abusive || b.decision === 'DISMISS', { message: 'Chỉ đánh dấu báo cáo sai khi bác bỏ', path: ['abusive'] })),
  async (req, res) => {
    const { decision, note, abusive } = req.body;
    const report = await Report.findOne({ _id: oid(req.params.id), status: 'OPEN' });
    if (!report) throw new AppError(409, 'ALREADY_RESOLVED', 'Báo cáo đã được xử lý');
    const job = report.targetType === 'JOB' ? await Job.findById(report.targetId) : null;
    const review = report.targetType === 'REVIEW' ? await Review.findById(report.targetId) : null;
    if (review && decision === 'V2') throw new AppError(400, 'VALIDATION_ERROR', 'Khiếu nại đánh giá chỉ chọn Bác bỏ, Cảnh cáo hoặc Khóa tài khoản');
    const offenderId = job ? job.employerId : review ? review.reviewerId : report.targetId;
    const reviewLink = review && `/${(await User.findById(review.revieweeId).select('role'))?.role === 'EMPLOYER' ? 'employer/company' : 'student/profile'}`;
    await mongoose.connection.transaction(async (session) => {
      // Điều kiện status OPEN trong lệnh cập nhật: 2 admin cùng bấm thì chỉ một người xử lý được
      const claimed = await Report.updateOne({ _id: report._id, status: 'OPEN' }, {
        status: decision === 'DISMISS' ? 'DISMISSED' : 'RESOLVED',
        resolution: { level: decision === 'DISMISS' ? undefined : decision, note, ...(abusive && { abusive: true }), adminId: req.user._id, at: new Date() },
      }, { session });
      if (!claimed.modifiedCount) throw new AppError(409, 'ALREADY_RESOLVED', 'Báo cáo đã được xử lý');
      // Báo kết quả cho người gửi; báo cáo sai thì nói rõ là đã ghi nhận
      let title, body;
      if (abusive) {
        title = 'Báo cáo của bạn bị xác định là sai';
        body = `Báo cáo không đúng sự thật đã được ghi nhận vào tài khoản. ${ABUSE_LIMIT} báo cáo sai trong 90 ngày sẽ tạm khóa chức năng báo cáo.`;
      } else if (decision === 'DISMISS') {
        title = review ? 'Khiếu nại đánh giá không được chấp nhận' : 'Báo cáo đã được xem xét';
        body = review ? 'Đánh giá được giữ nguyên.' : 'Quản trị viên chưa thấy vi phạm.';
      } else {
        title = review ? 'Khiếu nại đánh giá được chấp nhận' : 'Báo cáo đã được xử lý';
        body = review ? 'Đánh giá đã bị ẩn và điểm của bạn được tính lại.' : 'Quản trị viên đã xử lý vi phạm.';
      }
      await notify(report.reporterId, 'REPORT_RESULT', title, `${body} Ghi chú: ${note}`, reviewLink || null, session);
      if (decision === 'DISMISS') return;
      if (review) {
        await Review.updateOne({ _id: review._id }, { isHidden: true, hiddenReason: `Khiếu nại được chấp nhận: ${note}` }, { session });
        await recomputeRating(review.revieweeId, session);
      }
      await Violation.create([{ userId: offenderId, reportId: report._id, level: decision, note, adminId: req.user._id }], { session });
      // ponytail: V2 với báo cáo USER chỉ ghi vi phạm + thông báo; thêm "ẩn toàn bộ tin của user" nếu nhóm cần
      if (decision === 'V2' && job && job.status !== 'HIDDEN') await hideJob(job, `Vi phạm: ${note}`, req.user._id, session);
      if (decision === 'V3') {
        const u = await User.findById(offenderId).session(session);
        if (u && u.role !== 'ADMIN') await lockUser(u, `Vi phạm nghiêm trọng: ${note}`, req.user._id, session);
        // Các báo cáo khác đang chờ về cùng người (hoặc tin của họ) được đóng theo
        const theirJobs = await Job.find({ employerId: offenderId }).distinct('_id').session(session);
        await Report.updateMany(
          { status: 'OPEN', $or: [{ targetType: 'USER', targetId: offenderId }, { targetType: 'JOB', targetId: { $in: theirJobs } }] },
          { status: 'RESOLVED', resolution: { level: 'V3', note: `Đã khóa tài khoản theo báo cáo ${report._id}`, adminId: req.user._id, at: new Date() } },
          { session },
        );
      }
      const label = { V1: 'Cảnh cáo', V2: 'Ẩn nội dung vi phạm', V3: 'Khóa tài khoản' }[decision];
      await notify(offenderId, 'VIOLATION', `Xử lý vi phạm: ${label}`, note, null, session);
    });
    await audit(req, 'REPORT_RESOLVE', 'REPORT', report._id, { decision, note });
    ok(res, await Report.findById(report._id));
  });

// API-62
router.get('/admin/reviews', async (req, res) => {
  const { isHidden, rating } = req.query;
  const filter = { ...(isHidden && { isHidden: isHidden === 'true' }), ...(rating && { rating: Number(rating) }) };
  const [items, meta] = await list(Review, filter, req.query, '-createdAt', ['reviewerId revieweeId', 'fullName role']);
  ok(res, items, meta);
});

// API-63: ẩn → tính lại điểm (FR-ADM-06)
router.patch('/admin/reviews/:id/hide', validate(reason), async (req, res) => {
  const r = await Review.findOneAndUpdate({ _id: oid(req.params.id), isHidden: false }, { isHidden: true, hiddenReason: req.body.reason }, { returnDocument: 'after' });
  if (!r) throw new AppError(409, 'INVALID_STATUS', 'Đánh giá không tồn tại hoặc đã bị ẩn');
  await recomputeRating(r.revieweeId);
  await audit(req, 'REVIEW_HIDE', 'REVIEW', r._id, { reason: req.body.reason });
  ok(res, r);
});

router.patch('/admin/reviews/:id/unhide', async (req, res) => {
  const r = await Review.findOneAndUpdate({ _id: oid(req.params.id), isHidden: true }, { isHidden: false, $unset: { hiddenReason: 1 } }, { returnDocument: 'after' });
  if (!r) throw new AppError(409, 'INVALID_STATUS', 'Đánh giá không ở trạng thái ẩn');
  await recomputeRating(r.revieweeId);
  await audit(req, 'REVIEW_UNHIDE', 'REVIEW', r._id);
  ok(res, r);
});

// Danh sách gói (cả đang tắt)
router.get('/admin/plans', async (req, res) => ok(res, await Plan.find().sort('price')));

// API-64: đổi giá chỉ ảnh hưởng giao dịch mới (Payment giữ planSnapshot + amount)
router.put('/admin/plans/:id', validate(z.object({ price: z.number().int().positive('Giá phải > 0').optional(), isActive: z.boolean().optional() })), async (req, res) => {
  const p = await Plan.findByIdAndUpdate(oid(req.params.id), req.body, { returnDocument: 'after' });
  if (!p) throw new AppError(404, 'NOT_FOUND', 'Không tìm thấy gói');
  await audit(req, 'PLAN_UPDATE', 'PLAN', p._id, req.body);
  ok(res, p);
});

// API-65: lọc theo trạng thái + tháng (giờ Việt Nam), doanh thu theo bộ lọc
router.get('/admin/payments', async (req, res) => {
  const { status, month } = req.query;
  const filter = { ...(status && { status }) };
  // EXPIRED là trạng thái tính toán: DB vẫn lưu PENDING đã quá hạn
  if (status === 'EXPIRED') Object.assign(filter, { status: 'PENDING', expiresAt: { $lt: new Date() } });
  else if (status === 'PENDING') Object.assign(filter, { expiresAt: { $gte: new Date() } });
  if (/^\d{4}-\d{2}$/.test(month || '')) {
    const [y, m] = month.split('-').map(Number);
    filter.createdAt = { $gte: new Date(Date.UTC(y, m - 1, 1) - 7 * 3600_000), $lt: new Date(Date.UTC(y, m, 1) - 7 * 3600_000) };
  }
  const { page, limit, skip } = paging(req.query);
  const [items, total, [sum]] = await Promise.all([
    Payment.find(filter).select('-ipnRaw').sort('-createdAt').skip(skip).limit(limit).populate('employerId', 'fullName email employer.company.name'),
    Payment.countDocuments(filter),
    Payment.aggregate([{ $match: { ...filter, status: 'SUCCESS' } }, { $group: { _id: null, total: { $sum: '$amount' } } }]),
  ]);
  ok(res, items, { page, limit, total, revenue: sum?.total || 0 });
});

// API-66: FR-ADM-08 kích hoạt thủ công, ghi audit log (ai, khi nào, lý do)
// T-05: kèm paymentId (giao dịch lệch tiền / IPN không đến) → chốt luôn giao dịch đó SUCCESS để doanh thu đúng
router.post('/admin/employers/:id/premium',
  validate(reason.extend({ planCode: z.string().optional(), paymentId: z.string().optional() }).refine((b) => b.planCode || b.paymentId, { message: 'Chọn gói hoặc giao dịch', path: ['planCode'] })),
  async (req, res) => {
    const u = await User.findOne({ _id: oid(req.params.id), role: 'EMPLOYER' });
    if (!u) throw new AppError(404, 'NOT_FOUND', 'Không tìm thấy nhà tuyển dụng');
    if (u.status === 'LOCKED') throw new AppError(409, 'ACCOUNT_LOCKED', 'Tài khoản đang bị khóa');
    if (req.body.paymentId) {
      const payment = await Payment.findOne({ _id: oid(req.body.paymentId), employerId: u._id, status: 'PENDING' });
      if (!payment) throw new AppError(409, 'INVALID_STATUS', 'Giao dịch không tồn tại hoặc đã được xử lý');
      await settle(payment, { gatewayCode: 'MANUAL' });
      const premiumUntil = (await User.findById(u._id)).employer.premiumUntil;
      await audit(req, 'PREMIUM_MANUAL', 'PAYMENT', payment._id, { paymentId: payment._id, reason: req.body.reason, premiumUntil });
      return ok(res, { premiumUntil });
    }
    const plan = await Plan.findOne({ code: req.body.planCode });
    if (!plan) throw new AppError(400, 'INVALID_PLAN', 'Gói không tồn tại');
    const premiumUntil = await extendPremium(u._id, plan.durationDays);
    await audit(req, 'PREMIUM_MANUAL', 'USER', u._id, { planCode: plan.code, reason: req.body.reason, premiumUntil });
    await notify(u._id, 'PAYMENT_SUCCESS', 'Premium đã được kích hoạt', `${plan.name} có hiệu lực đến ${premiumUntil.toLocaleDateString('vi-VN')}`, '/employer');
    ok(res, { premiumUntil });
});

export default router;
