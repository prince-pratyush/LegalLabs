import { useEffect, useState } from "react";
import { matterApi } from "./api.js";

/** Whether the workspace asks for a matter. False until known: the server decides either way. */
export function useMatterRequired(): boolean {
  const [required, setRequired] = useState(false);
  useEffect(() => {
    let live = true;
    matterApi.options().then(
      (options) => live && setRequired(options.require_for_queries),
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, []);
  return required;
}
