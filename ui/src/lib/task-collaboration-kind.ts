import { createContext, useContext } from "react";

export const TaskCollaborationKind = createContext<"ordinary" | "analysis" | "loading">("ordinary");
export const useTaskCollaborationKind = () => useContext(TaskCollaborationKind);
