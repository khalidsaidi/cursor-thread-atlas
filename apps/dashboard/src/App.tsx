import { createBrowserRouter, Navigate, RouterProvider } from 'react-router-dom';
import Marketing from '@/routes/Marketing';

const router = createBrowserRouter([
  { path: '/', element: <Marketing /> },
  { path: '/app', element: <Navigate to="/" replace /> },
]);

function App() {
  return <RouterProvider router={router} />;
}

export default App;
