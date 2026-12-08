import { useEffect, useRef, useState } from 'react';
import { useParams } from 'react-router-dom';
import Cookies from 'js-cookie';

export default function UsernameLoginPage() {
  const { encodedUsername } = useParams();
  const started = useRef(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    async function login() {
      try {
        const response = await fetch(`${import.meta.env.VITE_SOCKET_URL}/adsgpt/loginpage/${encodeURIComponent(encodedUsername)}`, { cache: 'no-store' });
        const result = await response.json();
        if (!response.ok || !result.ok || !result.token) throw new Error(result.message || 'Unable to log in.');
        const domain = `.${window.location.hostname.split('.').slice(-2).join('.')}`;
        const options = { path: '/', secure: true, sameSite: 'Lax', domain };
        Cookies.remove('access-token', { path: '/' });
        Cookies.set('access-token', result.token, { ...options, expires: 1 });
        for (const name of ['amember_login', 'amember_pass']) {
          Cookies.remove(name, { path: '/' });
          Cookies.remove(name, options);
        }
        window.location.replace('/adstudio');
      } catch (err) { setError(err.message); }
    }
    login();
  }, [encodedUsername]);

  return <main className="min-h-screen flex items-center justify-center p-6">
    <div role="status" className="space-y-4">
      <h1 className="text-xl font-semibold">AdsGPT login</h1>
      {error ? <><p role="alert">{error}</p><a href={`${import.meta.env.VITE_AMEMBER_URL}/login`}>Go to login</a></> : <p>Signing you in...</p>}
    </div>
  </main>;
}
