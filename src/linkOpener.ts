import { errorText } from "./errors";
import { Desk } from "./mygo";

/** Opens links outside the app. `onProblem` gets "" at every press, then why the newest press's
 *  link did not open: a late refusal of an earlier one is not shown. */
export function linkOpener(onProblem: (problem: string) => void): (url: string) => void {
 let press = 0;
 return url => {
  const mine = ++press;
  onProblem("");
  void Desk.openExternalURL(url).catch(error => { if (mine === press) onProblem(errorText(error)); });
 };
}
