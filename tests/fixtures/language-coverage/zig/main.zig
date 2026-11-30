const helper_mod = @import("./helper.zig");
const Widget = struct {
    pub fn run(self: *Widget) void {
        start();
    }
    fn start() void {}
};
pub fn main() void {
    helper();
}
