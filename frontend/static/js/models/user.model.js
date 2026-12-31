import { initialsOfName } from "../core/format.js";
export class User {
  constructor(data = {}) { Object.assign(this, data); }
  get isStudent()  { return this.role === "student"; }
  get isEmployer() { return this.role === "employer"; }
  get isAdmin()    { return this.role === "admin"; }
  get isIdentityVerified() { return this.verification_status === "verified"; }
  get initials() { return initialsOfName(this.full_name || "?"); }
  static from(data) { return new User(data); }
}