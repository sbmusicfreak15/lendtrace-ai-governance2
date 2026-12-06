import { Component, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./ui/app";

class Boundary extends Component<{ children: ReactNode }, { err: Error | null }> {
  state = { err: null as Error | null };
  static getDerivedStateFromError(err: Error) { return { err }; }
  componentDidCatch(err: Error) { console.error(err); }
  render() {
    if (this.state.err) return <div className="crash"><h1>Something went wrong</h1><p>{this.state.err.message}</p><p><a href="#/app" onClick={() => this.setState({ err: null })}>Return to Overview</a> · <a href="#/" onClick={() => this.setState({ err: null })}>Product page</a></p></div>;
    return this.props.children;
  }
}
window.addEventListener("hashchange", () => { /* reset boundary on navigation */ });
createRoot(document.getElementById("root")!).render(<Boundary><App /></Boundary>);
