/** The controller of a mounted editor, for what the screen does not show yet. */
import { Controller } from '../../../screen/controller';
import type { Workbook } from '../../../screen/workbook';

export function watchControllers() {
  const attach = Controller.prototype.attach;
  let last: Controller | undefined;
  Controller.prototype.attach = function (this: Controller, workbook: Workbook) {
    last = this;
    attach.call(this, workbook);
  };
  return {
    last: (): Controller => last!,
    restore: () => {
      Controller.prototype.attach = attach;
    },
  };
}
