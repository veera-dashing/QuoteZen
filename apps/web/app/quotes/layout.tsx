'use client';

import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { useRouter } from 'next/navigation';
import Link from 'next/link';
import { clearToken, getRole, getToken, loginPath, type Role } from '@/lib/api';
import ThemeToggle from '@/components/ThemeToggle';
import Logo from '@/components/Logo';
import ChangePasswordButton from '@/components/ChangePasswordDialog';
import GoToTop from '@/components/GoToTop';

export default function QuotesLayout({ children }: { children: ReactNode }) {
  const router = useRouter();
  const [ready, setReady] = useState(false);
  const [role, setRole] = useState<Role | null>(null);

  useEffect(() => {
    if (!getToken()) router.replace(loginPath());
    else {
      setRole(getRole());
      setReady(true);
    }
  }, [router]);

  if (!ready) return <div className="center">Loading…</div>;

  // Reference data is visible to all internal staff (everyone except read-only viewers).
  const canSeeReference = role !== null && role !== 'viewer';

  return (
    <div>
      <header className="qheader">
        <div className="brand">
          <Logo />
          <small>quotes</small>
        </div>
        <nav className="qnav">
          <Link href="/quotes">Quotes</Link>
          {canSeeReference && <Link href="/admin">Reference data</Link>}
          <ThemeToggle />
          <ChangePasswordButton />
          <button
            className="ghost"
            data-unsaved-guard
            onClick={() => {
              clearToken();
              router.replace('/login');
            }}
          >
            Sign out
          </button>
        </nav>
      </header>
      <main className="main" style={{ maxWidth: 1440, margin: '0 auto' }}>
        {children}
      </main>
      <GoToTop />
    </div>
  );
}
