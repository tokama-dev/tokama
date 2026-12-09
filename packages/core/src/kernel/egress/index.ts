// Egress: the one place that sends data off this machine.
export { postGzipJson, type PostFailure, type PostJsonOptions, type PostReply } from "./post.js";
export { postJson, sendDelete, type DeleteOptions, type RequestFailure, type RequestOptions, type RequestReply } from "./request.js";
