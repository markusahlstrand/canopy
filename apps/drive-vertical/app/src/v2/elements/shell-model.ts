export class ShellModel {
  expanded = false;
  toggle() {
    this.expanded = !this.expanded;
  }
  collapse() {
    this.expanded = false;
  }
}
