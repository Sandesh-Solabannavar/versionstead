import { toast } from "./components/ui/toast";

type UndoNotice = Omit<Parameters<typeof toast.add>[0], "actionProps" | "onClose" | "id"> & {
  id: string;
  undo: () => void;
};
/** The notices on screen that offer Undo, newest last. */
let offered: { id: string; run: () => void }[] = [];

/** A notice with an Undo button, which the Undo shortcut also reaches while the notice shows. */
export function undoToast({ undo, ...notice }: UndoNotice) {
  const { id } = notice;
  const withdraw = () => {
    offered = offered.filter((item) => item.id !== id);
  };
  const run = () => {
    withdraw();
    toast.close(id);
    undo();
  };
  withdraw();
  offered.push({ id, run });
  toast.add({ ...notice, onClose: withdraw, actionProps: { children: "Undo", onClick: run } });
}

/** Undoes what the newest notice offers. Once the notice has gone, nothing: it may be long forgotten. */
export function undoLast(): boolean {
  const last = offered.at(-1);
  last?.run();
  return last !== undefined;
}
