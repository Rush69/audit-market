import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { Buffer } from "buffer";
import "@solana/wallet-adapter-react-ui/styles.css";
import "./index.css";
import App from "./App";

// Anchor / web3.js need Buffer in the browser.
if (typeof (window as unknown as { Buffer?: unknown }).Buffer === "undefined") {
  (window as unknown as { Buffer: typeof Buffer }).Buffer = Buffer;
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>
);
