WASM_OUT := ../public/engine.wasm
WASM_EXEC_OUT := ../public/wasm_exec.js

.PHONY: build build-tinygo test clean

build:
	mkdir -p ../public
	GOOS=js GOARCH=wasm go build -ldflags="-s -w" -o $(WASM_OUT) ./cmd/wasm
	cp "$$(go env GOROOT)/lib/wasm/wasm_exec.js" $(WASM_EXEC_OUT) 2>/dev/null || cp "$$(go env GOROOT)/misc/wasm/wasm_exec.js" $(WASM_EXEC_OUT)
	@echo "Built Go WASM binary at $(WASM_OUT)"

build-tinygo:
	mkdir -p ../public
	tinygo build -o $(WASM_OUT) -target wasm -no-debug ./cmd/wasm
	cp "$$(tinygo env TINYGOROOT)/targets/wasm_exec.js" $(WASM_EXEC_OUT)
	@echo "Built TinyGo WASM binary at $(WASM_OUT)"

test:
	go test -v ./...

clean:
	rm -f $(WASM_OUT) $(WASM_EXEC_OUT)
