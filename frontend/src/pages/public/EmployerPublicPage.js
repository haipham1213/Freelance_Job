import React, { Component } from 'react';
import { Link } from 'react-router-dom';
import {
  ArrowDown, ArrowLeft, ArrowUpRight, BriefcaseBusiness, CalendarDays,
  Clock, Flag, Globe, MapPin, MessageSquare, Sparkles, Star,
} from 'lucide-react';
import { api } from '../../api';
import { AuthContext } from '../../context/AuthContext';
import { Stars, Empty, Avatar, Pagination, ErrorState } from '../../components/ui';
import { shiftText } from '../../components/JobRow';
import ReportModal from '../../components/ReportModal';
import ErrorPage from './ErrorPage';
import { date, salary, shiftTag, timeAgo } from '../../utils/format';
import withRouter from '../../utils/withRouter';
import '../../styles/employer-public.css';

// Chỉ hiển thị liên kết HTTP(S) do công ty cung cấp.
const safeSite = (raw) => {
  try {
    const u = new URL(raw);
    return /^https?:$/.test(u.protocol) ? { href: u.href, host: u.host.replace(/^www\./, '') } : null;
  } catch { return null; }
};

const rating1 = new Intl.NumberFormat('vi-VN', { minimumFractionDigits: 1, maximumFractionDigits: 1 });

const CompanyJob = ({ job, from }) => {
  const location = [job.district, job.city].filter(Boolean).join(', ');
  const shift = shiftText(job) || shiftTag(job.shifts || []);
  const excerpt = (job.excerpt ?? job.description ?? '').replace(/\s+/g, ' ').trim();
  const [pay, unit] = salary(job).split('/');
  const posted = timeAgo(job.createdAt);
  return (
    <Link to={`/jobs/${job._id}`} state={{ from }} className="ep-job" aria-labelledby={`ep-job-${job._id}`}>
      <span className="ep-job-icon"><BriefcaseBusiness size={21} aria-hidden="true" /></span>
      <div className="ep-job-body">
        <h3 id={`ep-job-${job._id}`}>{job.title}</h3>
        <div className="ep-job-meta">
          {location && <span><MapPin size={15} aria-hidden="true" />{location}</span>}
          <span><Clock size={15} aria-hidden="true" />{shift}</span>
        </div>
        {excerpt && <p className="ep-job-excerpt">{excerpt}</p>}
        {job.isFeatured && <span className="ep-featured"><Sparkles size={14} aria-hidden="true" />Nổi bật</span>}
      </div>
      <div className="ep-job-pay">
        <span>{pay}{unit && <small> / {unit}</small>}</span>
        <small>{job.applicationCount > 0 ? `${job.applicationCount} ứng viên` : 'Chưa có ứng viên'}</small>
        {posted && <small>Đăng <time dateTime={job.createdAt}>{posted.toLocaleLowerCase('vi-VN')}</time></small>}
      </div>
      <span className="ep-job-arrow"><ArrowUpRight size={20} aria-hidden="true" /></span>
    </Link>
  );
};

const CompanyLoading = () => (
  <div className="container page ep-page" role="status">
    <span className="sr-only">Đang tải hồ sơ công ty…</span>
    <div className="ep-loading" aria-hidden="true">
      <div className="ep-breadcrumb ep-placeholder" />
      <div className="ep-hero">
        <div className="ep-cover" />
        <div className="ep-identity">
          <div className="ep-logo"><div className="ep-placeholder" /></div>
          <div className="ep-identity-body"><div className="ep-placeholder" /><div className="ep-placeholder" /></div>
        </div>
      </div>
      <div className="ep-layout">
        <div className="ep-panel ep-placeholder" />
        <div className="ep-panel ep-placeholder" />
      </div>
    </div>
  </div>
);

// SCR-C06 / FR-PRO-04
class EmployerPublicPage extends Component {
  static contextType = AuthContext;
  state = { data: null, meta: null, error: null, pageError: null, loadingPage: false, report: false };
  requestId = 0;
  componentDidMount() { this.load(1); }
  componentDidUpdate(prev) {
    if (prev.params.id !== this.props.params.id) {
      this.setState({ data: null, meta: null, error: null, pageError: null, loadingPage: false, report: false });
      this.load(1);
    }
  }
  componentWillUnmount() { this.requestId += 1; }

  load = async (page) => {
    const requestId = ++this.requestId;
    const { id } = this.props.params;
    if (this.state.data) this.setState({ loadingPage: true, pageError: null });
    try {
      const r = await api.get(`/employers/${id}?page=${page}`);
      if (requestId !== this.requestId || id !== this.props.params.id) return;
      const { employer } = r.data;
      document.title = `${employer.company?.name || employer.fullName || 'Nhà tuyển dụng'} – UniShift`;
      this.setState({ data: r.data, meta: r.meta, error: null, pageError: null, loadingPage: false });
    } catch (error) {
      if (requestId !== this.requestId || id !== this.props.params.id) return;
      // Lỗi khi chuyển trang đánh giá không thay thế toàn bộ hồ sơ công ty.
      this.setState(this.state.data ? { pageError: { error, page }, loadingPage: false } : { error });
    }
  };

  retry = () => { this.setState({ error: null }); this.load(1); };

  render() {
    const { data, meta, error, pageError, loadingPage, report } = this.state;
    if (error) {
      return error.status === 404 ? <ErrorPage code={404} message={error.message} /> : (
        <div className="container page ep-page"><ErrorState error={error} onRetry={this.retry} /></div>
      );
    }
    if (!data) return <CompanyLoading />;
    const { employer, openJobs, reviews } = data;
    const company = employer.company || {};
    const { user } = this.context;
    const site = company.website ? safeSite(company.website) : null;
    const name = company.name || employer.fullName || 'Nhà tuyển dụng';
    const address = [company.address, company.district, company.city].filter(Boolean).join(', ');
    const openTotal = meta?.openJobsTotal ?? openJobs.length;
    const reviewTotal = meta?.total ?? reviews.length;
    const hasRating = employer.ratingCount > 0;
    const joined = date(employer.createdAt);
    const canReport = user && user.role !== 'ADMIN' && String(user._id) !== String(employer._id);
    return (
      <div className="container page ep-page">
        <Link className="ep-breadcrumb" to="/jobs"><ArrowLeft size={17} aria-hidden="true" />Tất cả việc làm</Link>
        <header className="ep-hero">
          <div className="ep-cover" aria-hidden="true" />
          <div className="ep-identity">
            <div className="ep-logo" aria-hidden="true">
              <span>{name.trim().charAt(0).toUpperCase()}</span>
              {company.logoUrl && (
                <img key={company.logoUrl} src={company.logoUrl} alt="" onError={(event) => { event.currentTarget.hidden = true; }} />
              )}
            </div>
            <div className="ep-identity-body">
              {employer.isPremium && <span className="ep-premium"><Sparkles size={15} aria-hidden="true" />Premium</span>}
              <h1>{name}</h1>
              {(address || site) && (
                <div className="ep-meta">
                  {address && <span><MapPin size={18} aria-hidden="true" />{address}</span>}
                  {site && (
                    <a href={site.href} target="_blank" rel="noopener noreferrer nofollow ugc" title={site.href}>
                      <Globe size={17} aria-hidden="true" />{site.host}<ArrowUpRight size={15} aria-hidden="true" />
                      <span className="sr-only"> (mở trong tab mới)</span>
                    </a>
                  )}
                </div>
              )}
            </div>
            {openTotal > 0 && <a className="ep-cta" href="#pub-open">Xem việc đang tuyển<ArrowDown size={18} aria-hidden="true" /></a>}
          </div>
        </header>

        <div className="ep-layout">
          <aside className="ep-sidebar" aria-labelledby="pub-about">
            <div className="ep-panel ep-summary">
              <h2 id="pub-about">{company.description ? 'Giới thiệu công ty' : 'Thông tin công ty'}</h2>
              {company.description && <p className="pre ep-about">{company.description}</p>}
              <dl className="ep-facts">
                <div>
                  <dt><span className="ep-fact-icon"><BriefcaseBusiness size={19} aria-hidden="true" /></span>Việc đang tuyển</dt>
                  <dd>{openTotal}</dd>
                </div>
                <div>
                  <dt><span className="ep-fact-icon"><Star size={19} aria-hidden="true" /></span>Đánh giá</dt>
                  <dd>{hasRating ? <>{rating1.format(employer.ratingAvg)}<small> / 5 · {employer.ratingCount} lượt</small></> : <small>Chưa có đánh giá</small>}</dd>
                </div>
                {joined && (
                  <div>
                    <dt><span className="ep-fact-icon"><CalendarDays size={19} aria-hidden="true" /></span>Tham gia UniShift</dt>
                    <dd><time dateTime={employer.createdAt}>{joined}</time></dd>
                  </div>
                )}
              </dl>
              {canReport && (
                <button className="ep-report" type="button" onClick={() => this.setState({ report: true })}>
                  <Flag size={16} aria-hidden="true" />Báo cáo nhà tuyển dụng
                </button>
              )}
            </div>
          </aside>

          <div className="ep-content">
            <section aria-labelledby="pub-open">
              <div className="ep-section-heading">
                <h2 id="pub-open" tabIndex={-1}>Việc đang tuyển</h2>
                <span className="ep-count" aria-label={`${openTotal} việc đang tuyển`}>{openTotal}</span>
              </div>
              {openJobs.length ? (
                <>
                  <ol className="ep-job-list">
                    {openJobs.map((job) => <li key={job._id}><CompanyJob job={job} from={this.props.location.pathname} /></li>)}
                  </ol>
                  {openTotal > openJobs.length && <p className="ep-list-note">Đang hiển thị {openJobs.length} trong {openTotal} tin mới nhất.</p>}
                </>
              ) : (
                <div className="ep-panel"><Empty icon={BriefcaseBusiness} title="Chưa có tin đang tuyển" /></div>
              )}
            </section>

            <section aria-labelledby="pub-reviews">
              <div className="ep-section-heading">
                <h2 id="pub-reviews">Đánh giá từ sinh viên</h2>
                <span className="ep-count" aria-label={`${reviewTotal} đánh giá`}>{reviewTotal}</span>
              </div>
              {loadingPage && <span role="status" className="sr-only">Đang tải trang đánh giá…</span>}
              {pageError && <ErrorState error={pageError.error} title="Không tải được trang đánh giá" onRetry={() => this.load(pageError.page)} />}
              <div className="ep-panel ep-review-list" aria-busy={loadingPage}>
                {reviews.length ? reviews.map((review) => {
                  const reviewer = review.reviewerId?.fullName || 'Sinh viên';
                  return (
                    <article key={review._id} className="ep-review">
                      <div className="ep-review-head">
                        <Avatar src={review.reviewerId?.avatarUrl} name={reviewer} />
                        <div><h3>{reviewer}</h3><Stars value={review.rating} /></div>
                        <time dateTime={review.createdAt}>{timeAgo(review.createdAt)}</time>
                      </div>
                      {review.comment ? <blockquote className="pre">{review.comment}</blockquote> : <p className="ep-review-unwritten">Không có bình luận</p>}
                    </article>
                  );
                }) : <Empty icon={MessageSquare} title="Chưa có đánh giá nào" />}
              </div>
              <Pagination meta={meta} onPage={this.load} scrollTarget="pub-reviews" />
            </section>
          </div>
        </div>
        {report && <ReportModal targetType="USER" targetId={employer._id} onClose={() => this.setState({ report: false })} />}
      </div>
    );
  }
}

export default withRouter(EmployerPublicPage);
