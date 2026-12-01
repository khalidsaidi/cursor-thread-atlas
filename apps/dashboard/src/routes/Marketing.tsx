import { ArrowDownToLine, ArrowRight, ArrowUpRight } from 'lucide-react';
import atlasIcon from '../../../extension/resources/thread-atlas.png';
import walkthrough from '../../../extension/resources/thread-atlas-walkthrough.png';
import './Marketing.css';

declare const __ATLAS_VERSION__: string;
declare const __ATLAS_PLATFORMS__: { target: string; label: string; download: string }[];

const repository = 'https://github.com/khalidsaidi/cursor-thread-atlas';

function DownloadLink({ compact = false }) {
  return (
    <a className={`atlas-button ${compact ? 'atlas-button-compact' : ''}`} href="#downloads">
      <ArrowDownToLine size={17} aria-hidden="true" />
      Choose a platform
    </a>
  );
}

export default function Marketing() {
  return (
    <div className="atlas-site">
      <header className="atlas-nav atlas-wrap">
        <a className="atlas-brand" href="#top">
          <img src={atlasIcon} width="32" height="32" alt="" />
          Thread Atlas
        </a>
        <nav aria-label="Main navigation">
          <a href="#workflow">Workflow</a>
          <a href="#install">Install</a>
          <a href={`${repository}/issues`}>
            Support <ArrowUpRight size={13} aria-hidden="true" />
          </a>
        </nav>
        <DownloadLink compact />
      </header>

      <main id="top">
        <section className="atlas-hero atlas-wrap" aria-labelledby="hero-title">
          <p className="atlas-version">
            CURSOR EXTENSION <span /> v{__ATLAS_VERSION__}
          </p>
          <h1 id="hero-title">
            Find your thread.
            <br className="atlas-hero-break" /> Pick up the work.
          </h1>
          <p className="atlas-lede">
            Open your project, find the thread you were working on, and reopen the original chat.
            Copy a recap when you want to continue in a fresh chat.
          </p>
          <div className="atlas-actions">
            <DownloadLink />
            <a className="atlas-text-link" href="#install">
              Installation guide <ArrowRight size={16} aria-hidden="true" />
            </a>
          </div>

          <figure className="atlas-capture">
            <a href={walkthrough} aria-label="View the full-size Thread Atlas screenshot">
              <img
                src={walkthrough}
                width="1296"
                height="683"
                alt="The Thread Atlas sidebar shows threads under sample-app, billing-api, and docs-site. Fix CSV export is selected, with its saved next action, original conversations, and Copy Recap in the detail panel."
              />
            </a>
            <figcaption>Thread Atlas in Cursor with three sample projects and their threads.</figcaption>
          </figure>
        </section>

        <section id="workflow" className="atlas-section atlas-wrap">
          <div className="atlas-section-intro">
            <h2>Pick up where you left off</h2>
            <p>
              Back in <code>sample-app</code> to finish <strong>Fix CSV export</strong>? Open that
              thread to see the investigation, review, and next test together.
            </p>
          </div>
          <ol className="atlas-workflow">
            <li>
              <h3>Find the thread</h3>
              <p>
                Expand your project in the sidebar or use <strong>Search</strong> to find the title.
              </p>
            </li>
            <li>
              <h3>Reopen the original chat</h3>
              <p>
                If the thread has several conversations, choose the one you want from{' '}
                <strong>Sessions</strong>.
              </p>
            </li>
            <li>
              <h3>Continue in a fresh chat</h3>
              <p>
                Use <strong>Copy Recap</strong> to bring the thread’s decisions and next action with
                you.
              </p>
            </li>
          </ol>
        </section>

        <section id="install" className="atlas-install">
          <div className="atlas-wrap atlas-install-grid">
            <div>
              <h2>Install in Cursor</h2>
              <ol>
                <li>
                  Download the <code>.vsix</code> for the operating system and processor running the
                  Cursor extension.
                </li>
                <li>
                  Run <strong>Extensions: Install from VSIX…</strong> in Cursor’s Command Palette
                  and select the file.
                </li>
                <li>
                  Open <strong>Thread Atlas</strong> in the Activity Bar. Open{' '}
                  <strong>History Sources</strong> and choose <strong>Refresh Local History</strong>
                  .
                </li>
              </ol>
              <h3 id="downloads">Downloads by platform</h3>
              <ul className="atlas-platforms">
                {__ATLAS_PLATFORMS__.map(({ target, label, download }) => (
                  <li key={target}>
                    {download ? (
                      <a href={`${import.meta.env.BASE_URL}${download}`} download>
                        {label}
                      </a>
                    ) : (
                      label
                    )}
                    <code>{target}</code>
                  </li>
                ))}
              </ul>
              <a className="atlas-text-link" href={`${repository}/releases/latest`}>
                GitHub Releases <ArrowUpRight size={14} aria-hidden="true" />
              </a>
            </div>
            <div>
              <h3>Supported history</h3>
              <dl>
                <dt>Cursor</dt>
                <dd>
                  Completed conversations from a supported local history index. Reopen from the
                  original Cursor workspace.
                </dd>
                <dt>Claude Code Desktop on Windows</dt>
                <dd>
                  Completed, unarchived sessions from local profiles, including WSL sessions opened
                  from the Windows app.
                </dd>
                <dt>OpenAI Codex</dt>
                <dd>
                  Completed local conversations. Open in Codex Desktop or resume in the Codex CLI.
                </dd>
                <dt>Grok Build</dt>
                <dd>Completed local terminal sessions. Resume with the official Grok Build CLI.</dd>
                <dt>Earlier Thread Atlas records</dt>
                <dd>
                  Saved history and recaps. Original sessions can open when Atlas can match them to
                  an available source.
                </dd>
              </dl>
              <p>
                <strong>History Sources</strong> shows what’s available and the last successful
                refresh for each source.
              </p>
            </div>
          </div>
        </section>

        <section className="atlas-section atlas-wrap atlas-data" aria-labelledby="data-title">
          <h2 id="data-title">Your archive stays local.</h2>
          <p>
            Atlas imports when you choose <strong>Refresh</strong> and reads Cursor history in
            read-only mode. It stores titles, session references, short excerpts, and saved work in
            Cursor’s local extension storage. <strong>Copy Recap</strong> puts text on your
            clipboard for you to review and share.
          </p>
        </section>
      </main>

      <footer className="atlas-footer atlas-wrap">
        <span>Thread Atlas</span>
        <a href={repository}>
          Source on GitHub <ArrowUpRight size={14} aria-hidden="true" />
        </a>
        <a href={`${repository}/releases`}>
          Releases <ArrowUpRight size={14} aria-hidden="true" />
        </a>
        <a href={`${repository}/issues`}>
          Report an issue <ArrowUpRight size={14} aria-hidden="true" />
        </a>
      </footer>
    </div>
  );
}
