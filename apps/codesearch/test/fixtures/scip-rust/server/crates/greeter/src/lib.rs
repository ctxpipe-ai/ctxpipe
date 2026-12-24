pub struct Greeter;

impl Greeter {
    pub fn greet(&self) -> &'static str {
        "hello"
    }
}
