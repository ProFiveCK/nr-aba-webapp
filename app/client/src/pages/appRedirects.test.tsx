import { renderToString } from 'react-dom/server';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { describe, expect, it, vi } from 'vitest';
import { AbaWorkflow } from './AbaWorkflow';
import { Admin } from './Admin';
import { ForexTTApp } from './ForexTTApp';

const auth = vi.hoisted(() => ({ user: null as unknown }));
vi.mock('../contexts/useAuth', () => ({ useAuth: () => auth }));
vi.mock('../contexts/useToast', () => ({ useToast: () => ({}) }));
vi.mock('../contexts/useConfirm', () => ({ useConfirm: () => ({}) }));

// Server rendering runs no effects, so a real <Navigate> never moves. This one
// prints where it would go instead, resolved exactly as <Navigate> resolves it.
vi.mock('react-router-dom', async (importOriginal) => {
    const router = await importOriginal<typeof import('react-router-dom')>();
    const { createElement } = await import('react');
    return {
        ...router,
        Navigate: ({ to }: { to: string }) => createElement('output', null, router.useResolvedPath(to).pathname),
    };
});

/** Renders the portal at `url` and returns where it redirects, or null when a section shows. */
function redirectFrom(url: string): string | null {
    const html = renderToString(
        <MemoryRouter initialEntries={[url]}>
            <Routes>
                <Route path="aba/*" element={<AbaWorkflow />} />
                <Route path="forex-tt/*" element={<ForexTTApp />} />
                <Route path="admin/*" element={<Admin />} />
            </Routes>
        </MemoryRouter>,
    );
    return html.match(/<output>(.*?)<\/output>/)?.[1] ?? null;
}

const reviewerOnly = { role: 'user', permissions: { review_forex_tt: true } };
const submitter = { role: 'user', permissions: { submit_forex_tt: true } };

describe('app routers', () => {
    it.each([
        { user: submitter, from: '/forex-tt', to: '/forex-tt/submit' },
        { user: submitter, from: '/forex-tt/no/such/page', to: '/forex-tt/submit' },
        { user: reviewerOnly, from: '/forex-tt/submit', to: '/forex-tt/review' },
        { user: { role: 'user' }, from: '/aba', to: '/aba/generator' },
        { user: { role: 'user' }, from: '/aba/reviewer', to: '/aba/generator' },
        { user: { role: 'reviewer' }, from: '/aba/no/such/page', to: '/aba/generator' },
        { user: { role: 'admin' }, from: '/admin', to: '/admin/signups' },
        { user: { role: 'admin' }, from: '/admin/no/such/page', to: '/admin/signups' },
    ])('send $from to $to in one step', ({ user, from, to }) => {
        auth.user = user;
        expect(redirectFrom(from)).toBe(to);
        expect(redirectFrom(to)).toBeNull();
    });
});
