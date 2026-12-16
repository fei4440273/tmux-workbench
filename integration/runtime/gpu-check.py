"""Verify that the NVIDIA driver compiles and runs a 1-thread integer add kernel."""
import ctypes as c

cuda = c.CDLL('libcuda.so.1')


def check(call, *args):
    code = getattr(cuda, call)(*args)
    if code:
        name = c.c_char_p()
        cuda.cuGetErrorName(code, c.byref(name))
        raise RuntimeError(f'{call}: {code} {name.value!r}')


ptx = b"""
.version 7.0
.target sm_75
.address_size 64
.visible .entry test(.param .u64 result, .param .u32 a, .param .u32 b)
{
    .reg .b32 %r<3>;
    .reg .b64 %p;
    ld.param.u64 %p, [result];
    ld.param.u32 %r0, [a];
    ld.param.u32 %r1, [b];
    add.u32 %r2, %r0, %r1;
    st.global.u32 [%p], %r2;
    ret;
}
"""
check('cuInit', 0)
device, context, module, kernel, output = c.c_int(), c.c_void_p(), c.c_void_p(), c.c_void_p(), c.c_uint64()
check('cuDeviceGet', c.byref(device), 0)
name = c.create_string_buffer(256)
check('cuDeviceGetName', name, len(name), device)
check('cuCtxCreate_v2', c.byref(context), 0, device)
try:
    check('cuModuleLoadData', c.byref(module), ptx)
    check('cuModuleGetFunction', c.byref(kernel), module, b'test')
    check('cuMemAlloc_v2', c.byref(output), c.c_size_t(4))
    a, b, result = c.c_uint32(17), c.c_uint32(25), c.c_uint32()
    params = (c.c_void_p * 3)(c.addressof(output), c.addressof(a), c.addressof(b))
    check('cuLaunchKernel', kernel, 1, 1, 1, 1, 1, 1, 0, None, params, None)
    check('cuCtxSynchronize')
    check('cuMemcpyDtoH_v2', c.byref(result), output, c.c_size_t(4))
    if result.value != 42:
        raise RuntimeError(f'Got {result.value} instead of 42')
    print(f'{name.value.decode()} CUDA PASS: 17 + 25 = {result.value}')
finally:
    check('cuCtxDestroy_v2', context)
