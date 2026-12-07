import React from "react";
import ReactDOM from "react-dom/client";
import { BrowserRouter, useLocation } from "react-router-dom"; // ← added useLocation
import App from "./App.jsx";
import "./index.css";

function PrelineInitOnRouteChange() {
  const { pathname } = useLocation();
  React.useEffect(() => {
    // re-scan DOM for new components after navigation
    window.HSStaticMethods?.autoInit();
  }, [pathname]);
  return null;
}

ReactDOM.createRoot(document.getElementById("root")).render(
  <React.StrictMode>
    <BrowserRouter basename="/pensieve/client">
      <PrelineInitOnRouteChange />
      <App />
    </BrowserRouter>
  </React.StrictMode>
);
