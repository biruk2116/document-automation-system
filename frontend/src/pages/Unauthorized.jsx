import { Link } from 'react-router-dom';
import { useAuth } from '../hooks/useAuth';
import { defaultFallbackRouteForRole } from '../utils/notificationNavigation';

export default function Unauthorized() {
  const { user } = useAuth();
  const homePath = user ? defaultFallbackRouteForRole(user.role) : '/login';

  return (
    <div className="unauthorized-page">
      <h1>Access Denied</h1>
      <p>You don't have permission to view this page.</p>
      <Link to={homePath}>Go back</Link>
    </div>
  );
}
