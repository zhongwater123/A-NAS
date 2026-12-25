// 墨水屏: the paired screens an administrator manages, kept in memory.
import type { EinkScreen, EinkVisitor } from "../../api.generated";
import { apiError, http } from "../server";

export function einkScreen(name: string, fields: Partial<EinkScreen> = {}): EinkScreen {
  return {
    id: `scr_${name}`,
    name,
    createdAt: "2026-11-20T09:00:00Z",
    role: "todo",
    pollMinutes: 15,
    ...fields,
  };
}

export function einkHandlers(
  initial: EinkScreen[] = [],
  initialVisitor: EinkVisitor = { ssid: "", passwordConfigured: false },
) {
  const screens = [...initial];
  // visitor is 访客模式 as the NAS keeps it; password is what it saved last.
  const visitor = {
    state: { ...initialVisitor },
    password: undefined as string | undefined,
  };
  const taken = (name: string, id = "") => screens.some((screen) => screen.name === name && screen.id !== id);
  const handlers = [
    http.get("/api/v1/eink/screens/visitor", ({ response }) => response(200).json(visitor.state)),
    http.put("/api/v1/eink/screens/visitor", async ({ request, response }) => {
      const { ssid, password } = await request.json();
      if (password !== undefined && password !== "" && password.length < 8) {
        return response(422).json(apiError("validation_failed"));
      }
      if (password !== undefined) visitor.password = password;
      visitor.state = {
        ...visitor.state,
        ssid,
        passwordConfigured: password === undefined ? visitor.state.passwordConfigured : password !== "",
      };
      return response(200).json(visitor.state);
    }),
    http.post("/api/v1/eink/screens/visitor", async ({ request, response }) => {
      const { on } = await request.json();
      if (on && !visitor.state.ssid) return response(422).json(apiError("validation_failed"));
      const { until: _, ...rest } = visitor.state;
      visitor.state = on
        ? {
            ...rest,
            until: new Date(Date.now() + 4 * 60 * 60 * 1000).toISOString(),
          }
        : rest;
      return response(200).json(visitor.state);
    }),
    http.get("/api/v1/eink/screens", ({ response }) => response(200).json({ items: screens })),
    http.post("/api/v1/eink/screens", async ({ request, response }) => {
      const { name } = await request.json();
      if (taken(name)) return response(409).json(apiError("conflict", "a screen has this name"));
      const screen = einkScreen(name);
      screens.push(screen);
      return response(201).json({
        screen,
        token: "TOKENTOKENTOKENTOKENTOKENTOKENTOKENTOKENTOKEN",
      });
    }),
    http.patch("/api/v1/eink/screens/{screenId}", async ({ params, request, response }) => {
      const { name, role, pollMinutes } = await request.json();
      const screen = screens.find((item) => item.id === params.screenId);
      if (!screen) return response(404).json(apiError("not_found"));
      if (name !== undefined && taken(name, screen.id)) {
        return response(409).json(apiError("conflict", "a screen has this name"));
      }
      Object.assign(screen, {
        name: name ?? screen.name,
        role: role ?? screen.role,
        pollMinutes: pollMinutes ?? screen.pollMinutes,
      });
      return response(200).json(screen);
    }),
    http.delete("/api/v1/eink/screens/{screenId}", ({ params, response }) => {
      const at = screens.findIndex((item) => item.id === params.screenId);
      if (at < 0) return response(404).json(apiError("not_found"));
      screens.splice(at, 1);
      return response(204).empty();
    }),
  ];
  return { handlers, screens, visitor };
}
