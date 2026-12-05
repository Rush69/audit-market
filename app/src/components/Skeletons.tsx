/** Shared loading indicators: spinner + skeleton panels in the shape of
 * the real UI, so the app never looks dead while data is in flight. */

export function Spinner({ size = 15 }: { size?: number }) {
  return (
    <span
      className="spinner"
      style={{ width: size, height: size }}
      role="progressbar"
      aria-label="Loading"
    />
  );
}

function SkeletonLines({ lines, shortLast = true }: { lines: number; shortLast?: boolean }) {
  return (
    <>
      {Array.from({ length: lines }, (_, i) => (
        <div
          key={i}
          className={`skeleton-line ${shortLast && i === lines - 1 ? "skeleton-short" : ""}`}
        />
      ))}
    </>
  );
}

/** Full dashboard in skeleton form, shown while the first markets load. */
export function DashboardSkeleton({ stage }: { stage: string }) {
  return (
    <div className="dashboard" aria-busy="true" aria-label="Loading markets">
      <section className="hero-card skeleton-hero">
        <div className="hero-left">
          <div className="skeleton-line skeleton-short" />
          <div className="skeleton-line" />
          <div className="skeleton-line" />
          <div className="skeleton-line skeleton-short" />
        </div>
      </section>

      <div className="dash-mid">
        <section className="panel chart-panel">
          <div className="skeleton-line skeleton-short" />
          <div className="skeleton-chart" />
          <div className="skeleton-line skeleton-short" />
        </section>
        <div className="dash-side">
          <section className="panel buy-panel">
            <div className="skeleton-line skeleton-short" />
            <SkeletonLines lines={4} />
          </section>
        </div>
      </div>

      <div className="dash-bottom">
        <section className="panel overview-panel">
          <div className="skeleton-line skeleton-short" />
          <SkeletonLines lines={2} />
        </section>
        <section className="panel activity-panel">
          <div className="skeleton-line skeleton-short" />
          <SkeletonLines lines={3} />
        </section>
      </div>

      <p className="muted skeleton-stage">
        <Spinner size={14} />
        {stage || "Loading markets…"}
      </p>
    </div>
  );
}

/** Audit-log rail while the log is being fetched and replay-checked. */
export function AuditLogSkeleton() {
  return (
    <div className="audit-log" aria-busy="true">
      <div className="audit-head">
        <span className="skeleton-line skeleton-short" />
      </div>
      <p className="inline-spinner-row">
        <Spinner size={14} />
        Loading audit log…
      </p>
      <p className="muted small">Verifying audit log…</p>
      <ol className="log-timeline">
        {[0, 1, 2].map((i) => (
          <li key={i} className="log-item">
            <span className="log-dot skeleton-dot" aria-hidden="true" />
            <div className="log-body">
              <div className="skeleton-line skeleton-short" />
              <div className="skeleton-line" />
            </div>
          </li>
        ))}
      </ol>
    </div>
  );
}

/** One shimmering timeline row (history view / activity feed while loading). */
export function LogRowSkeleton() {
  return (
    <li className="log-item" aria-hidden="true">
      <span className="log-dot skeleton-dot" />
      <div className="log-body">
        <div className="skeleton-line skeleton-short" />
        <div className="skeleton-line" />
      </div>
    </li>
  );
}
