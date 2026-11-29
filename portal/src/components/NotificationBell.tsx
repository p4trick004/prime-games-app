import { useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { Ic } from "./ui";

export interface Notice {
  id: string;
  title: string;
  sub?: string;
  tone?: "gold" | "cyan" | "green" | "red" | "gray";
  to?: string;
  href?: string;
}

export function NotificationBell({ items, buttonClass = "notif-btn", label = "Notifications" }: {
  items: Notice[];
  buttonClass?: string;
  label?: string;
}) {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onClick = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setOpen(false); };
    document.addEventListener("mousedown", onClick);
    document.addEventListener("keydown", onKey);
    return () => { document.removeEventListener("mousedown", onClick); document.removeEventListener("keydown", onKey); };
  }, [open]);

  const count = items.length;

  return (
    <div className="notif" ref={wrapRef}>
      <button
        type="button"
        className={buttonClass}
        aria-label={`${label} (${count})`}
        aria-haspopup="true"
        aria-expanded={open}
        title={label}
        onClick={() => setOpen((v) => !v)}
      >
        <Ic name="bell" size={18} />
        {count > 0 ? <span className="pip">{count > 99 ? "99+" : count}</span> : null}
      </button>
      {open ? (
        <div className="notif-panel" role="dialog" aria-label={label}>
          <div className="notif-head"><strong>{label}</strong><span>{count === 0 ? "Clear" : `${count} active`}</span></div>
          {count === 0 ? (
            <p className="notif-empty">You're all caught up.</p>
          ) : (
            <ul>
              {items.map((n) => {
                const body = (
                  <>
                    <span className={`n-dot ${n.tone ?? "cyan"}`} />
                    <span className="n-body">
                      <strong>{n.title}</strong>
                      {n.sub ? <em>{n.sub}</em> : null}
                    </span>
                  </>
                );
                return (
                  <li key={n.id}>
                    {n.to ? (
                      <Link to={n.to} onClick={() => setOpen(false)}>{body}</Link>
                    ) : n.href ? (
                      <a href={n.href} target="_blank" rel="noopener" onClick={() => setOpen(false)}>{body}</a>
                    ) : (
                      <div>{body}</div>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      ) : null}
    </div>
  );
}