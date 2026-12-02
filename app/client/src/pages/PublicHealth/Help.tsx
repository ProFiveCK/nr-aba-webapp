import { useFitForDutyAccess } from '../../features/public-health/format';
import { helpTopicsFor } from '../../features/public-health/help';
import type { HelpPart } from '../../features/public-health/help';

/** The help centre: every topic this person's access covers, on one page. */
export function Help() {
  const topics = helpTopicsFor(useFitForDutyAccess());
  const jump = (id: string) => document.getElementById(`help-${id}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' });

  return (
    <div className="grid gap-5 lg:grid-cols-[14rem_minmax(0,1fr)] lg:items-start">
      <nav aria-label="Help topics" className="app-panel p-4 lg:sticky lg:top-4">
        <h2 className="wellness-section-title">Help</h2>
        <ul className="mt-3 space-y-0.5 text-sm">
          {topics.map((topic) => (
            <li key={topic.id}>
              <a href={`#help-${topic.id}`} onClick={(e) => { e.preventDefault(); jump(topic.id); }}
                className="block rounded-lg px-2 py-1.5 font-medium text-gray-700 hover:bg-[#f5f8fc] hover:text-brand">
                {topic.title}
              </a>
            </li>
          ))}
        </ul>
      </nav>

      <div className="min-w-0 space-y-5">
        {topics.map((topic) => (
          <section key={topic.id} id={`help-${topic.id}`} className="app-panel scroll-mt-4 p-5 sm:p-6">
            <h3 className="text-lg font-semibold text-gray-900">{topic.title}</h3>
            <div className="mt-3 space-y-4">
              {topic.parts.map((part, i) => <Part key={i} part={part} />)}
            </div>
          </section>
        ))}
      </div>
    </div>
  );
}

function Part({ part }: { part: HelpPart }) {
  return (
    <div className="space-y-2 text-sm leading-relaxed text-gray-700">
      {part.heading && <h4 className="font-semibold text-gray-900">{part.heading}</h4>}
      {part.text && <p><Rich text={part.text} /></p>}
      {part.steps && <ol className="list-decimal space-y-1 pl-5">{part.steps.map((s) => <li key={s}><Rich text={s} /></li>)}</ol>}
      {part.points && <ul className="list-disc space-y-1 pl-5">{part.points.map((s) => <li key={s}><Rich text={s} /></li>)}</ul>}
    </div>
  );
}

/** Help text with `**words**` in bold and {site} as this site's address. */
function Rich({ text }: { text: string }) {
  const pieces = text.replace('{site}', window.location.origin).split(/\*\*(.+?)\*\*/);
  return <>{pieces.map((piece, i) => (i % 2 ? <strong key={i} className="font-semibold text-gray-900">{piece}</strong> : piece))}</>;
}
