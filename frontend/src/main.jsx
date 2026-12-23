import React, { Component } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App.jsx';
import Splash from './Splash.jsx';
import './index.css';
import './tailwind-utilities.css';
import { initKeycloak, freshAuthHeader } from './lib/auth.js';
import { reporter, reportError, installGlobalHandlers } from './lib/errorReport.js';
import { t } from './lib/i18n.js';

// Errors caught in the browser go to the backend log (lib/errorReport.js). Installed before
// sign-in so an error during start-up is kept; it is sent once a token exists.
installGlobalHandlers();
reporter.setSender(async (errors, { keepalive }) => {
  const r = await fetch('/api/web-errors', {
    method: 'POST',
    keepalive,
    headers: { 'content-type': 'application/json', ...(await freshAuthHeader()) },
    body: JSON.stringify({ errors }),
  });
  if (!r.ok) throw Object.assign(new Error(`web-errors answered ${r.status}`), { status: r.status });
});

// Last line of defence: an error outside a screen (header, navigation, live tape) used to leave
// a blank page. Now it shows a message, and the error with its component stack is reported.
class RootBoundary extends Component {
  constructor(p) { super(p); this.state = { err: null }; }
  static getDerivedStateFromError(err) { return { err }; }
  componentDidCatch(err, info) { reportError('app.render', err, info?.componentStack); reporter.flush(); }
  render() {
    if (!this.state.err) return this.props.children;
    return (
      <div className="screen-error" role="alert">
        <h2>{t('app.crashTitle')}</h2>
        <p>{t('app.crashBody')}</p>
        <pre>{String(this.state.err.message || this.state.err)}</pre>
        <button type="button" className="btn" onClick={() => window.location.reload()}>{t('app.reload')}</button>
      </div>
    );
  }
}

initKeycloak()
  .then((authenticated) => {
    if (authenticated) {
      const root = createRoot(document.getElementById('root'));
      // Splash renders first — a few seconds of themed animation — then
      // swaps itself out for the real dashboard once it's done. The actual
      // App component doesn't mount until the splash finishes, so this
      // isn't just a visual overlay sitting on top of a half-loaded app.
      root.render(<Splash onDone={() => root.render(<React.StrictMode><RootBoundary><App /></RootBoundary></React.StrictMode>)} />);
    }
  })
  .catch((err) => {
    console.error('Keycloak init failed', err); // not reported: without a sign-in there is no token to send it with
    document.getElementById('root').innerText = 'Could not reach the login server. Is Keycloak running?';
  });

  //This is added because 
  //Before React even even renders the app, it first aska Key cloak "is there a valid session?"- if not , it redirects the browser to Keycloak's login page.
  //automatically. Only once that comes back successful does your actual Dashboard/Incidents/etc. app render.