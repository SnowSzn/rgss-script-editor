/**
 * Generates the self-contained Ruby 3.x debug agent script for MKXP-Z,
 * written to `.rgss-script-editor/debug/agent.rb` when starting a debug session.
 *
 * Performance architecture:
 * - Captures each script's `RubyVM::InstructionSequence` once at compile time
 *   via `TracePoint.new(:script_compiled)` (zero runtime cost during gameplay).
 * - Binds breakpoints directly to their target bytecode line via
 *   `TracePoint#enable(target: iseq, target_line: line, target_thread: main)`
 *   so 99.999% of game lines execute at native Ruby VM speed (~60 FPS).
 * - Global `:line` TracePoint (`@tp_step`) stays DISABLED while running freely
 *   and is enabled ONLY during stepping (`next`, `stepIn`, `stepOut`) or `pause`.
 * - A lightweight background TCP reader thread (`IO.select` / blocking read,
 *   0% CPU when idle) applies live breakpoint edits, `pause`, exception toggles,
 *   and `disconnect` immediately without polling inside hot loops.
 */
export function generateRubyDebugAgent(): string {
  return `#==============================================================================
# ** RGSS Script Editor Debug Agent (MKXP-Z / Ruby 3.x)
#------------------------------------------------------------------------------
# Auto-generated before each debug session. Do not edit manually.
#==============================================================================

module RGSSDebugAgent
  SCOPE_LOCALS = 1
  SCOPE_SELF = 2
  SCOPE_GLOBALS = 3
  DYNAMIC_REF_START = 10

  HANDSHAKE_TIMEOUT_SEC = 10.0
  MAX_STRING_PREVIEW = 200
  MAX_OBJECT_PREVIEW = 120
  MAX_INLINE_ARRAY = 8
  DEFAULT_PAGE_COUNT = 100
  MAX_STACK_FRAMES = 40

  IGNORED_GLOBALS = {
    '$!' => true, '$@' => true, '$_' => true, '$~' => true, '$&' => true,
    '$\`' => true, "$'" => true, '$+' => true, '$1' => true, '$2' => true,
    '$3' => true, '$4' => true, '$5' => true, '$6' => true, '$7' => true,
    '$8' => true, '$9' => true, '$=' => true, '$*' => true, '$$' => true,
    '$?' => true, '$:' => true, '$"' => true, '$/' => true, '$\\\\' => true,
    '$,' => true, '$;' => true, '$.' => true, '$<' => true, '$>' => true,
    '$0' => true, '$-0' => true, '$-a' => true, '$-d' => true, '$-F' => true,
    '$-i' => true, '$-I' => true, '$-l' => true, '$-p' => true, '$-v' => true,
    '$-w' => true, '$-W' => true, '$LOAD_PATH' => true, '$LOADED_FEATURES' => true,
    '$PROGRAM_NAME' => true, '$FILENAME' => true, '$VERBOSE' => true,
    '$SAFE' => true, '$KCODE' => true, '$stdin' => true, '$stdout' => true,
    '$stderr' => true, '$defout' => true, '$deferr' => true,
    '$CHILD_STATUS' => true, '$ERROR_INFO' => true, '$ERROR_POSITION' => true,
    '$FS' => true, '$FIELD_SEPARATOR' => true, '$OFS' => true,
    '$OUTPUT_FIELD_SEPARATOR' => true, '$RS' => true, '$INPUT_RECORD_SEPARATOR' => true,
    '$ORS' => true, '$OUTPUT_RECORD_SEPARATOR' => true, '$NR' => true,
    '$INPUT_LINE_NUMBER' => true, '$LAST_READ_LINE' => true,
    '$DEFAULT_OUTPUT' => true, '$DEFAULT_INPUT' => true, '$PID' => true,
    '$PROCESS_ID' => true, '$MATCH' => true, '$PREMATCH' => true,
    '$POSTMATCH' => true, '$LAST_PAREN_MATCH' => true, '$LAST_MATCH_INFO' => true,
    '$IGNORECASE' => true, '$ARGV' => true, '$binding' => true
  }.freeze

  # Native C / RGSS getters whitelisted as side-effect-free for hover evaluation.
  # Ruby attr_reader/attr_accessor, Struct fields, and '?' predicate methods are
  # also whitelisted dynamically via RubyVM::InstructionSequence introspection.
  SAFE_NATIVE_GETTERS = {
    'class' => true, 'object_id' => true, 'hash' => true, 'size' => true,
    'length' => true, 'count' => true, 'bytesize' => true, 'chars' => true,
    'bytes' => true, 'keys' => true, 'values' => true, 'first' => true,
    'last' => true, 'min' => true, 'max' => true, 'minmax' => true,
    'begin' => true, 'end' => true, 'name' => true, 'superclass' => true,
    'ancestors' => true, 'constants' => true, 'instance_variables' => true,
    'class_variables' => true, 'to_s' => true, 'to_i' => true, 'to_f' => true,
    'to_sym' => true, 'to_a' => true, 'to_h' => true, 'inspect' => true,
    'abs' => true, 'ceil' => true, 'floor' => true, 'round' => true,
    'truncate' => true, 'numerator' => true, 'denominator' => true,
    'message' => true, 'backtrace' => true, 'encoding' => true, 'source' => true,
    'options' => true, 'string' => true, 'captures' => true,
    'named_captures' => true, 'status' => true, 'priority' => true,
    'red' => true, 'green' => true, 'blue' => true, 'alpha' => true,
    'gray' => true, 'x' => true, 'y' => true, 'z' => true, 'ox' => true,
    'oy' => true, 'width' => true, 'height' => true, 'xsize' => true,
    'ysize' => true, 'zsize' => true, 'visible' => true, 'opacity' => true,
    'zoom_x' => true, 'zoom_y' => true, 'angle' => true, 'mirror' => true,
    'bush_depth' => true, 'bush_opacity' => true, 'blend_type' => true,
    'color' => true, 'tone' => true, 'rect' => true, 'src_rect' => true,
    'viewport' => true, 'bitmap' => true, 'wave_amp' => true,
    'wave_length' => true, 'wave_speed' => true, 'wave_phase' => true,
    'windowskin' => true, 'contents' => true, 'cursor_rect' => true,
    'active' => true, 'pause' => true, 'arrows_visible' => true,
    'openness' => true, 'back_opacity' => true, 'contents_opacity' => true,
    'padding' => true, 'padding_bottom' => true, 'font' => true, 'bold' => true,
    'italic' => true, 'outline' => true, 'shadow' => true, 'out_color' => true,
    'default_name' => true, 'default_size' => true, 'default_bold' => true,
    'default_italic' => true, 'default_color' => true, 'default_outline' => true,
    'default_out_color' => true, 'default_shadow' => true, 'frame_rate' => true,
    'frame_count' => true, 'brightness' => true, 'bgm_volume' => true,
    'bgs_volume' => true, 'me_volume' => true, 'se_volume' => true,
    'bgm_pos' => true, 'bgs_pos' => true, 'dir4' => true, 'dir8' => true,
    'mouse_x' => true, 'mouse_y' => true, 'scroll_v' => true
  }.freeze

  HOVER_SKIPPED_MSG =
    'Not evaluated on hover (method call may affect game state — evaluate in Debug Console)'.freeze

  #----------------------------------------------------------------------------
  # * Loopback TCP Transport (length-prefixed Marshal 4.8 frames)
  #----------------------------------------------------------------------------
  class TcpTransport
    def initialize(port)
      require 'socket'
      @sock = TCPSocket.new('127.0.0.1', port)
      @sock.sync = true
      @write_lock = Mutex.new
    end

    def send_msg(hash)
      @write_lock.synchronize do
        return unless @sock && !@sock.closed?
        payload = Marshal.dump(hash)
        header = [payload.bytesize].pack('N')
        @sock.write(header + payload)
      end
    rescue StandardError
      close
    end

    def read_msg_blocking
      return nil unless @sock && !@sock.closed?
      hdr = read_exact(4)
      return nil unless hdr
      len = hdr.unpack1('N')
      return nil if len.nil? || len <= 0
      payload = read_exact(len)
      return nil unless payload
      Marshal.load(payload)
    rescue StandardError
      nil
    end

    def closed?
      @sock.nil? || @sock.closed?
    end

    def close
      @sock.close if @sock && !@sock.closed?
    rescue StandardError
      nil
    ensure
      @sock = nil
    end

    private

    def read_exact(n)
      buf = String.new(encoding: Encoding::BINARY)
      while buf.bytesize < n
        chunk = @sock.read(n - buf.bytesize)
        return nil if chunk.nil? || chunk.empty?
        buf << chunk
      end
      buf
    end
  end

  #----------------------------------------------------------------------------
  # * Agent Lifecycle
  #----------------------------------------------------------------------------
  def self.start
    return if @started
    @started = true
    @in_agent = true
    @connected = false

    @main_thread = Thread.current
    @lock = Mutex.new
    @queue_lock = Mutex.new
    @queue_cv = ConditionVariable.new
    @pause_queue = []

    @root_dir = normalize_slashes(File.expand_path('.'))
    @root_prefix = @root_dir.downcase + '/'
    @agent_key = normalize_key(File.expand_path(ENV['RGSS_DEBUG_AGENT'].to_s))

    @path_key_cache = {}       # { raw_path => normalized_key }
    @internal_path_cache = {}  # { raw_path => Boolean }
    @file_iseqs = {}           # { 'scripts/main.rb' => [InstructionSequence, ...] }
    @active_bp_tps = {}        # { 'scripts/main.rb' => [TracePoint, ...] }
    @breakpoints = {}          # { 'scripts/main.rb' => { 10 => nil | 'cond' } }

    @break_on_raised = false
    @break_on_uncaught = true
    @last_paused_exc = nil
    @step_mode = :none         # :none | :step_in | :next | :step_out
    @step_depth = 0
    @pause_requested = false
    @stop_on_entry = false
    @mute_audio_on_pause = false
    @ignore_internal_globals = true
    @config_done = false

    @paused = false
    @paused_binding = nil
    @paused_depth = 0
    @var_refs = {}
    @next_var_ref = DYNAMIC_REF_START

    port = ENV['RGSS_DEBUG_PORT'].to_i
    return if port <= 0

    @transport = TcpTransport.new(port)
    @connected = true

    setup_tracers
    start_reader_thread

    @transport.send_msg({
      'type' => 'hello',
      'token' => ENV['RGSS_DEBUG_TOKEN'].to_s,
      'ruby_version' => RUBY_VERSION.to_s,
      'mkxp' => !!(defined?($MKXP) && $MKXP)
    })

    # Wait for initial configDone (breakpoints & exception filters are applied
    # live by the reader thread as soon as they arrive)
    deadline = Time.now.to_f + HANDSHAKE_TIMEOUT_SEC
    while !@config_done && @connected && Time.now.to_f < deadline
      remaining = deadline - Time.now.to_f
      break if remaining <= 0
      msg = pop_queue_with_timeout([remaining, 0.1].min)
      handle_pause_command(msg) if msg
    end

    if @stop_on_entry && @connected
      @lock.synchronize do
        @pause_requested = true
        enable_step_tracer_locked
      end
    end
  rescue StandardError
    @connected = false
  ensure
    @in_agent = false
  end

  def self.stop
    @connected = false
    @lock.synchronize do
      disable_all_tracers_locked
    end
    clear_var_refs
    @transport.close if @transport
  end

  #----------------------------------------------------------------------------
  # * Background TCP Reader Thread (0% CPU while idle)
  #----------------------------------------------------------------------------
  def self.start_reader_thread
    @reader_thread = Thread.new do
      while @connected && @transport && !@transport.closed?
        msg = @transport.read_msg_blocking
        unless msg
          break
        end
        handle_incoming_from_reader(msg)
      end

      if @connected
        @connected = false
        @lock.synchronize { disable_all_tracers_locked }
        push_pause_command({ 'cmd' => 'disconnect' })
      end
    end
    @reader_thread.abort_on_exception = false
  end

  def self.push_pause_command(msg)
    @queue_lock.synchronize do
      @pause_queue << msg
      @queue_cv.signal
    end
  end

  def self.handle_incoming_from_reader(msg)
    return unless msg.is_a?(Hash)
    case msg['cmd']
    when 'setBreakpoints'
      apply_breakpoints(msg['file'].to_s.downcase, msg['breakpoints'])

    when 'setExceptionBreakpoints'
      @lock.synchronize do
        @break_on_raised = (msg['raised'] == true || msg['enabled'] == true)
        @break_on_uncaught = (msg['uncaught'] == true)
        sync_exception_tracer_locked
      end

    when 'pause'
      @lock.synchronize do
        @pause_requested = true
        enable_step_tracer_locked
      end

    when 'disconnect'
      @connected = false
      @lock.synchronize { disable_all_tracers_locked }
      push_pause_command(msg)

    when 'completions'
      if @lock.synchronize { @paused }
        push_pause_command(msg)
      else
        @transport.send_msg({
          'type' => 'response',
          'req_id' => msg['req_id'],
          'ok' => true,
          'body' => { 'targets' => [] }
        })
      end

    when 'variables', 'setVariable', 'evaluate'
      if @lock.synchronize { @paused }
        push_pause_command(msg)
      else
        @transport.send_msg({
          'type' => 'response',
          'req_id' => msg['req_id'],
          'ok' => false,
          'error' => 'not available'
        })
      end

    else
      # Handshake & paused-state commands: configDone, continue, next, stepIn, stepOut
      push_pause_command(msg)
    end
  rescue StandardError
    nil
  end

  def self.pop_queue_with_timeout(timeout_sec)
    @queue_lock.synchronize do
      @queue_cv.wait(@queue_lock, timeout_sec) if @pause_queue.empty?
      @pause_queue.shift
    end
  end

  #----------------------------------------------------------------------------
  # * TracePoint Management (Bytecode-Targeted Breakpoints + On-Demand Stepping)
  #----------------------------------------------------------------------------
  def self.setup_tracers
    # 1. Capture compiled InstructionSequences once per file (zero runtime cost)
    @tp_compiled = TracePoint.new(:script_compiled) do |tp|
      next unless @connected
      seq = tp.instruction_sequence
      next unless seq
      raw_path = seq.absolute_path || seq.path
      next unless raw_path
      key = cached_normalize_key(raw_path)
      next if cached_internal_file?(key, raw_path) || binary_bundle_key?(key)

      @lock.synchronize do
        list = (@file_iseqs[key] ||= [])
        list << seq
        bps = @breakpoints[key]
        if bps && !bps.empty?
          bps.each do |line, bp_cfg|
            unless attach_bp_locked(key, seq, line, bp_cfg)
              kind = bp_cfg['log_msg'] ? 'logpoint' : 'breakpoint'
              @transport.send_msg({
                'type' => 'output',
                'category' => 'stderr',
                'text' => "[RGSS Debugger] Could not bind #{kind} at #{key}:#{line} (no executable Ruby instruction on that line)\\n"
              })
            end
          end
        end
      end
    end
    @tp_compiled.enable

    # 2. Global :line TracePoint — stays DISABLED unless stepping or pausing!
    @tp_step = TracePoint.new(:line) do |tp|
      next if @in_agent || !@connected
      on_step_line_event(tp)
    end

    # 3. :raise TracePoint — stays DISABLED unless Raised Exceptions filter is enabled!
    @tp_raise = TracePoint.new(:raise) do |tp|
      next if @in_agent || !@connected || !@break_on_raised
      on_raise_event(tp)
    end
  end

  def self.enable_step_tracer_locked
    return unless @tp_step && @connected
    @tp_step.enable(target_thread: @main_thread) unless @tp_step.enabled?
  end

  def self.disable_step_tracer_locked
    return unless @tp_step
    @tp_step.disable if @tp_step.enabled?
  end

  def self.sync_exception_tracer_locked
    return unless @tp_raise
    if @break_on_raised && @connected
      @tp_raise.enable(target_thread: @main_thread) unless @tp_raise.enabled?
    else
      @tp_raise.disable if @tp_raise.enabled?
    end
  end

  def self.disable_all_tracers_locked
    if @tp_compiled
      @tp_compiled.disable if @tp_compiled.enabled?
      @tp_compiled = nil
    end
    if @tp_step
      @tp_step.disable if @tp_step.enabled?
      @tp_step = nil
    end
    if @tp_raise
      @tp_raise.disable if @tp_raise.enabled?
      @tp_raise = nil
    end
    @active_bp_tps.each_value do |tps|
      tps.each do |tp|
        tp.disable if tp.enabled?
      rescue StandardError
        nil
      end
    end
    @active_bp_tps.clear
  rescue StandardError
    nil
  end

  def self.apply_breakpoints(file_key, bps)
    @lock.synchronize do
      # Disable previous targeted TracePoints for this file
      old_tps = @active_bp_tps.delete(file_key)
      if old_tps
        old_tps.each do |tp|
          tp.disable if tp.enabled?
        rescue StandardError
          nil
        end
      end

      line_map = {}
      if bps.is_a?(Array)
        bps.each do |bp|
          next unless bp.is_a?(Hash)
          ln = bp['line'].to_i
          next if ln <= 0
          cond = bp['condition']
          hit_cond = bp['hitCondition']
          log_msg = bp['logMessage']
          line_map[ln] = {
            'cond' => (cond.is_a?(String) && !cond.strip.empty?) ? cond.strip : nil,
            'hit_cond' => (hit_cond.is_a?(String) && !hit_cond.strip.empty?) ? hit_cond.strip : nil,
            'log_msg' => (log_msg.is_a?(String) && !log_msg.empty?) ? log_msg : nil,
            'hits' => 0
          }
        end
      end

      if line_map.empty?
        @breakpoints.delete(file_key)
        return
      end

      @breakpoints[file_key] = line_map
      iseqs = @file_iseqs[file_key]
      if iseqs && !iseqs.empty?
        line_map.each do |line, bp_cfg|
          attached = false
          iseqs.each do |seq|
            attached = true if attach_bp_locked(file_key, seq, line, bp_cfg)
          end
          unless attached
            kind = bp_cfg['log_msg'] ? 'logpoint' : 'breakpoint'
            @transport.send_msg({
              'type' => 'output',
              'category' => 'stderr',
              'text' => "[RGSS Debugger] Could not bind #{kind} at #{file_key}:#{line} (no executable Ruby instruction on that line)\\n"
            })
          end
        end
      end
    end
  end

  def self.attach_bp_locked(file_key, seq, line, bp_cfg)
    return false unless @connected
    tp = TracePoint.new(:line) do |t|
      next if @in_agent || !@connected
      on_targeted_breakpoint(t, bp_cfg)
    end
    tp.enable(target: seq, target_line: line, target_thread: @main_thread)
    (@active_bp_tps[file_key] ||= []) << tp
    true
  rescue ArgumentError
    # Line does not correspond to a traceable bytecode instruction in this iseq
    false
  rescue StandardError
    false
  end

  #----------------------------------------------------------------------------
  # * Event Handlers
  #----------------------------------------------------------------------------
  def self.on_targeted_breakpoint(tp, bp_cfg)
    @in_agent = true
    begin
      log_msg = bp_cfg['log_msg']
      unless log_msg
        # Avoid double-stopping when @tp_step is already going to stop on this line
        if @step_mode == :step_in || @pause_requested
          return
        elsif @step_mode == :next && caller_locations.size <= @step_depth
          return
        elsif @step_mode == :step_out && caller_locations.size < @step_depth
          return
        end
      end

      cond = bp_cfg['cond']
      if cond && !cond.empty?
        return unless eval_condition(cond, tp.binding)
      end

      bp_cfg['hits'] = (bp_cfg['hits'] || 0) + 1
      hit_cond = bp_cfg['hit_cond']
      if hit_cond && !hit_cond.empty?
        return unless hit_condition_met?(hit_cond, bp_cfg['hits'])
      end

      if log_msg
        formatted = format_logpoint(log_msg, tp.binding)
        @transport.send_msg({
          'type' => 'output',
          'category' => 'console',
          'text' => "#{formatted}\\n",
          'file' => to_relative_display(tp.path),
          'line' => tp.lineno
        })
        return
      end

      pause_at('breakpoint', tp.path, tp.lineno, tp.binding, caller_locations.size)
    ensure
      @in_agent = false
    end
  end

  def self.hit_condition_met?(expr, hits)
    s = expr.strip
    if (m = /^(==|>=|<=|>|<|%)\\s*(\\d+)$/.match(s))
      op = m[1]
      n = m[2].to_i
      return false if op == '%' && n <= 0
      case op
      when '==' then hits == n
      when '>=' then hits >= n
      when '<=' then hits <= n
      when '>'  then hits > n
      when '<'  then hits < n
      when '%'  then (hits % n) == 0
      else false
      end
    elsif /^\\d+$/.match?(s)
      hits == s.to_i
    else
      true
    end
  end

  def self.format_logpoint(template, bnd)
    template.gsub(/\\{([^{}]+)\\}/) do
      expr = Regexp.last_match(1).strip
      begin
        val = eval(expr, bnd)
        val.is_a?(String) ? val : describe_value(val, false)['value']
      rescue Exception => e
        "<#{e.class}: #{e.message}>"
      end
    end
  end

  def self.on_step_line_event(tp)
    @in_agent = true
    begin
      file = tp.path
      line = tp.lineno
      return unless file && line && line > 0

      key = cached_normalize_key(file)
      return if cached_internal_file?(key, file) || binary_bundle_key?(key)

      stop_reason = nil
      depth = nil
      if @pause_requested
        @pause_requested = false
        stop_reason = @stop_on_entry ? 'entry' : 'pause'
        @stop_on_entry = false
      elsif @step_mode == :step_in
        stop_reason = 'step'
      elsif @step_mode == :next
        depth = caller_locations.size
        stop_reason = 'step' if depth <= @step_depth
      elsif @step_mode == :step_out
        depth = caller_locations.size
        stop_reason = 'step' if depth < @step_depth
      else
        # No step or pause pending; turn off global step tracer immediately
        @lock.synchronize { disable_step_tracer_locked }
        return
      end

      if stop_reason
        depth ||= caller_locations.size
        pause_at(stop_reason, file, line, tp.binding, depth)
      end
    ensure
      @in_agent = false
    end
  end

  def self.on_raise_event(tp)
    @in_agent = true
    begin
      exc = tp.raised_exception
      return unless exc.is_a?(StandardError)
      return if defined?(ScriptLoader::ResetLoader) && exc.is_a?(ScriptLoader::ResetLoader)
      return if defined?(RGSSReset) && exc.is_a?(RGSSReset)

      file = tp.path
      line = tp.lineno
      return unless file && line && line > 0
      key = cached_normalize_key(file)
      return if cached_internal_file?(key, file) || binary_bundle_key?(key)

      exc_name = safe_class_name(exc)
      exc_msg = begin
        exc.message.to_s
      rescue StandardError
        ''
      end
      desc = exc_msg.empty? ? exc_name : "#{exc_name}: #{exc_msg}"
      @last_paused_exc = exc
      pause_at('exception', file, line, tp.binding, caller_locations.size, exc_name, desc)
    ensure
      @in_agent = false
    end
  end

  # Called by ScriptLoader's top-level rescue block right before the game crashes
  # on an unhandled exception (zero runtime overhead while running).
  def self.on_uncaught_exception(exc)
    return unless @connected && @break_on_uncaught
    return if @in_agent
    return if @last_paused_exc && @last_paused_exc.equal?(exc)

    @in_agent = true
    begin
      @last_paused_exc = exc
      frames = build_exception_frames(exc)
      exc_name = safe_class_name(exc)
      exc_msg = begin
        exc.message.to_s
      rescue StandardError
        ''
      end
      desc = exc_msg.empty? ? "Uncaught #{exc_name}" : "Uncaught #{exc_name}: #{exc_msg}"

      @lock.synchronize do
        @step_mode = :none
        disable_step_tracer_locked
      end
      @paused_binding = TOPLEVEL_BINDING
      @paused_exception = exc
      @paused_depth = 0
      clear_var_refs

      @transport.send_msg({
        'type' => 'stopped',
        'reason' => 'exception',
        'text' => exc_name,
        'description' => desc,
        'frames' => frames
      })
      enter_pause_loop
    ensure
      @paused_exception = nil
      @in_agent = false
    end
  rescue StandardError
    nil
  end

  def self.build_exception_frames(exc)
    frames = []
    bt = exc.backtrace || []
    bt.each do |entry|
      m = /^(.*):(\\d+)(?::in \`([^']*)'|:in '([^']*)')?/.match(entry)
      next unless m
      f = m[1]
      ln = m[2].to_i
      fn = m[3] || m[4] || '<main>'
      k = cached_normalize_key(f)
      next if cached_internal_file?(k, f)

      frames << {
        'id' => frames.size,
        'name' => fn,
        'file' => to_relative_display(f),
        'line' => ln
      }
      break if frames.size >= MAX_STACK_FRAMES
    end
    frames
  end

  def self.pause_at(reason, file, line, bnd, depth, text = nil, description = nil)
    @lock.synchronize do
      @step_mode = :none
      disable_step_tracer_locked
    end
    @paused_binding = bnd
    @paused_depth = depth
    clear_var_refs

    payload = {
      'type' => 'stopped',
      'reason' => reason,
      'frames' => build_stack_frames(file, line)
    }
    payload['text'] = text if text
    payload['description'] = description if description
    @transport.send_msg(payload)

    enter_pause_loop
  end

  def self.enter_pause_loop
    saved_bgm_vol = mute_audio_for_pause
    @lock.synchronize { @paused = true }
    while @connected
      msg = pop_queue_with_timeout(0.25)
      next unless msg
      action = handle_pause_command(msg)
      break if action == :resume
    end
  ensure
    @lock.synchronize { @paused = false }
    restore_audio_after_pause(saved_bgm_vol)
    @paused_binding = nil
    clear_var_refs
  end

  def self.mute_audio_for_pause
    return nil unless @mute_audio_on_pause
    return nil unless defined?(Audio) && Audio.respond_to?(:bgm_volume) && Audio.respond_to?(:bgm_set_volume)
    vol = Audio.bgm_volume
    Audio.bgm_set_volume(0)
    vol
  rescue StandardError
    nil
  end

  def self.restore_audio_after_pause(saved_vol)
    return if saved_vol.nil?
    return unless defined?(Audio) && Audio.respond_to?(:bgm_set_volume)
    Audio.bgm_set_volume(saved_vol)
  rescue StandardError
    nil
  end

  def self.eval_condition(cond, bnd)
    !!eval(cond, bnd)
  rescue StandardError => e
    @transport.send_msg({
      'type' => 'output',
      'category' => 'stderr',
      'text' => "[RGSS Debugger] Breakpoint condition error (#{cond}): #{e.class}: #{e.message}\\n"
    })
    false
  end

  #----------------------------------------------------------------------------
  # * Paused-Thread Command Dispatch
  #----------------------------------------------------------------------------
  def self.handle_pause_command(msg)
    return nil unless msg.is_a?(Hash)
    case msg['cmd']
    when 'configDone'
      @stop_on_entry = (msg['stop_on_entry'] == true)
      @mute_audio_on_pause = (msg['mute_audio_on_pause'] == true)
      @ignore_internal_globals = (msg['ignore_internal_globals'] != false)
      @config_done = true
      nil

    when 'continue'
      @lock.synchronize do
        @step_mode = :none
        disable_step_tracer_locked
      end
      :resume

    when 'stepIn'
      @lock.synchronize do
        @step_mode = :step_in
        enable_step_tracer_locked
      end
      :resume

    when 'next'
      @lock.synchronize do
        @step_mode = :next
        @step_depth = @paused_depth
        enable_step_tracer_locked
      end
      :resume

    when 'stepOut'
      @lock.synchronize do
        @step_mode = :step_out
        @step_depth = @paused_depth
        enable_step_tracer_locked
      end
      :resume

    when 'variables'
      handle_variables(
        msg['req_id'],
        msg['ref'].to_i,
        msg['start'] ? msg['start'].to_i : 0,
        msg['count'] ? msg['count'].to_i : 0
      )
      nil

    when 'setVariable'
      handle_set_variable(
        msg['req_id'],
        msg['ref'].to_i,
        msg['name'].to_s,
        msg['value'].to_s
      )
      nil

    when 'evaluate'
      handle_evaluate(msg['req_id'], msg['expr'].to_s, msg['context'].to_s)
      nil

    when 'completions'
      handle_completions(msg['req_id'], msg['text'].to_s, msg['column'].to_i)
      nil

    when 'disconnect'
      stop
      :resume
    else
      nil
    end
  end

  #----------------------------------------------------------------------------
  # * Variable Inspection, Formatting & Expansion
  #----------------------------------------------------------------------------
  def self.clear_var_refs
    @var_refs.clear
    @next_var_ref = DYNAMIC_REF_START
  end

  def self.register_var_ref(obj)
    id = @next_var_ref
    @next_var_ref += 1
    @var_refs[id] = obj
    id
  end

  def self.handle_variables(req_id, ref, start_idx, count)
    vars = []
    if @paused_binding
      case ref
      when SCOPE_LOCALS
        if @paused_exception
          vars << serialize_var('$exception', @paused_exception)
        end
        @paused_binding.local_variables.sort.each do |name|
          val = begin
            @paused_binding.local_variable_get(name)
          rescue StandardError => e
            "<error: #{e.message}>"
          end
          vars << serialize_var(name.to_s, val)
        end

      when SCOPE_SELF
        slf = @paused_binding.receiver
        vars << serialize_var('self', slf)
        if !slf.is_a?(Module)
          slf_cls = slf.class
          if slf_cls.is_a?(Module) && module_has_vars?(slf_cls)
            vars << serialize_var('self.class', slf_cls)
          end
        end
        if slf.respond_to?(:instance_variables)
          slf.instance_variables.sort.each do |ivar|
            val = begin
              slf.instance_variable_get(ivar)
            rescue StandardError => e
              "<error: #{e.message}>"
            end
            vars << serialize_var(ivar.to_s, val)
          end
        end
        if slf.is_a?(Module)
          safe_class_variables(slf).sort.each do |cvar|
            val = begin
              slf.class_variable_get(cvar)
            rescue StandardError => e
              "<error: #{e.message}>"
            end
            vars << serialize_var(cvar.to_s, val)
          end
        end

      when SCOPE_GLOBALS
        vars = collect_global_variables

      else
        target = @var_refs[ref]
        vars = expand_object(target, start_idx, count) if target
      end
    end

    @transport.send_msg({
      'type' => 'response',
      'req_id' => req_id,
      'ok' => true,
      'body' => { 'variables' => vars }
    })
  rescue Exception => e
    @transport.send_msg({
      'type' => 'response',
      'req_id' => req_id,
      'ok' => false,
      'error' => "#{e.class}: #{e.message}"
    })
  end

  def self.collect_global_variables
    names = global_variables.map(&:to_s)
    if @ignore_internal_globals
      names.reject! do |name|
        IGNORED_GLOBALS[name] || /^\\$\\d+$/.match?(name)
      end
    end

    names.sort_by! do |name|
      priority =
        if name.start_with?('$game_') || name == '$scene'
          0
        elsif name.start_with?('$data_')
          1
        elsif name == '$DEBUG' || name == '$TEST' || name == '$BTEST' || name == '$MKXP'
          2
        else
          3
        end
      [priority, name]
    end

    names.map do |name|
      val = begin
        eval(name, TOPLEVEL_BINDING)
      rescue StandardError => e
        "<error: #{e.message}>"
      end
      serialize_var(name, val)
    end
  end

  def self.expand_object(obj, start_idx, count)
    page_count = count > 0 ? count : DEFAULT_PAGE_COUNT
    vars = []

    if obj.is_a?(Array)
      slice_start = start_idx < 0 ? 0 : start_idx
      slice_end = [slice_start + page_count, obj.length].min
      idx = slice_start
      while idx < slice_end
        vars << serialize_var("[#{idx}]", obj[idx])
        idx += 1
      end
      return vars
    end

    if obj.is_a?(Hash)
      entries = obj.to_a
      slice_start = start_idx < 0 ? 0 : start_idx
      slice_end = [slice_start + page_count, entries.length].min
      idx = slice_start
      while idx < slice_end
        k, v = entries[idx]
        vars << serialize_var(format_hash_key(k), v)
        idx += 1
      end
      return vars
    end

    if defined?(Color) && obj.is_a?(Color)
      return [
        serialize_var('red', obj.red),
        serialize_var('green', obj.green),
        serialize_var('blue', obj.blue),
        serialize_var('alpha', obj.alpha)
      ]
    end

    if defined?(Tone) && obj.is_a?(Tone)
      return [
        serialize_var('red', obj.red),
        serialize_var('green', obj.green),
        serialize_var('blue', obj.blue),
        serialize_var('gray', obj.gray)
      ]
    end

    if defined?(Rect) && obj.is_a?(Rect)
      return [
        serialize_var('x', obj.x),
        serialize_var('y', obj.y),
        serialize_var('width', obj.width),
        serialize_var('height', obj.height)
      ]
    end

    if defined?(Table) && obj.is_a?(Table)
      vars << serialize_var('xsize', obj.xsize)
      vars << serialize_var('ysize', obj.ysize)
      vars << serialize_var('zsize', obj.zsize)
      if obj.ysize <= 1 && obj.zsize <= 1
        limit = [obj.xsize, 64].min
        i = 0
        while i < limit
          vars << serialize_var("[#{i}]", obj[i])
          i += 1
        end
      end
      return vars
    end

    if defined?(Sprite) && obj.is_a?(Sprite)
      return expand_rgss_object(
        obj,
        %w[x y z ox oy zoom_x zoom_y angle mirror visible opacity blend_type bitmap src_rect viewport color tone]
      )
    end

    if defined?(Viewport) && obj.is_a?(Viewport)
      return expand_rgss_object(
        obj,
        %w[rect z ox oy visible color tone]
      )
    end

    if defined?(Window) && obj.is_a?(Window)
      return expand_rgss_object(
        obj,
        %w[x y z width height ox oy visible active opacity back_opacity contents_opacity openness padding windowskin contents viewport tone]
      )
    end

    if defined?(Bitmap) && obj.is_a?(Bitmap)
      return expand_rgss_object(obj, %w[width height rect font])
    end

    if defined?(Font) && obj.is_a?(Font)
      return expand_rgss_object(
        obj,
        %w[name size bold italic outline shadow color out_color],
        false
      )
    end

    if obj.is_a?(Struct)
      obj.members.each do |member|
        vars << serialize_var(member.to_s, obj[member])
      end
      return vars
    end

    if obj.is_a?(Module)
      obj.instance_variables.sort.each do |ivar|
        val = begin
          obj.instance_variable_get(ivar)
        rescue StandardError => e
          "<error: #{e.message}>"
        end
        vars << serialize_var(ivar.to_s, val)
      end
      safe_class_variables(obj).sort.each do |cvar|
        val = begin
          obj.class_variable_get(cvar)
        rescue StandardError => e
          "<error: #{e.message}>"
        end
        vars << serialize_var(cvar.to_s, val)
      end
      return vars
    end

    if obj.respond_to?(:instance_variables)
      obj.instance_variables.sort.each do |ivar|
        val = begin
          obj.instance_variable_get(ivar)
        rescue StandardError => e
          "<error: #{e.message}>"
        end
        vars << serialize_var(ivar.to_s, val)
      end
    end

    vars
  end

  def self.serialize_var(name, val)
    info = describe_value(val)
    entry = {
      'name' => name.to_s,
      'value' => info['value'],
      'type' => info['type'],
      'ref' => info['ref']
    }
    entry['indexed'] = info['indexed'] if info['indexed']
    entry['named'] = info['named'] if info['named']
    entry
  end

  def self.primitive_value?(val)
    val.nil? || val == true || val == false || val.is_a?(Numeric) || val.is_a?(Symbol) || val.is_a?(String)
  end

  def self.describe_value(val, register_ref = true)
    cls = safe_class_name(val)

    if val.nil? || val == true || val == false || val.is_a?(Numeric) || val.is_a?(Symbol)
      return { 'value' => val.inspect, 'type' => cls, 'ref' => 0 }
    end

    if val.is_a?(String)
      preview = val.inspect
      if preview.length > MAX_STRING_PREVIEW
        preview = preview[0, MAX_STRING_PREVIEW] + "...\\\" (len #{val.length})"
      end
      return { 'value' => preview, 'type' => cls, 'ref' => 0 }
    end

    if val.is_a?(Array)
      if val.empty?
        return { 'value' => '[]', 'type' => cls, 'ref' => 0 }
      end
      summary =
        if val.length <= MAX_INLINE_ARRAY && val.all? { |el| primitive_value?(el) }
          inline = val.inspect
          inline.length <= MAX_OBJECT_PREVIEW ? inline : "Array (#{val.length})"
        else
          "Array (#{val.length})"
        end
      return {
        'value' => summary,
        'type' => cls,
        'ref' => register_ref ? register_var_ref(val) : 0,
        'indexed' => val.length
      }
    end

    if val.is_a?(Hash)
      if val.empty?
        return { 'value' => '{}', 'type' => cls, 'ref' => 0 }
      end
      return {
        'value' => "Hash (#{val.size})",
        'type' => cls,
        'ref' => register_ref ? register_var_ref(val) : 0,
        'named' => val.size
      }
    end

    if defined?(Color) && val.is_a?(Color)
      return {
        'value' => format('Color(%g, %g, %g, %g)', val.red, val.green, val.blue, val.alpha),
        'type' => cls,
        'ref' => register_ref ? register_var_ref(val) : 0,
        'named' => 4
      }
    end

    if defined?(Tone) && val.is_a?(Tone)
      return {
        'value' => format('Tone(%g, %g, %g, %g)', val.red, val.green, val.blue, val.gray),
        'type' => cls,
        'ref' => register_ref ? register_var_ref(val) : 0,
        'named' => 4
      }
    end

    if defined?(Rect) && val.is_a?(Rect)
      return {
        'value' => "Rect(x=#{val.x}, y=#{val.y}, w=#{val.width}, h=#{val.height})",
        'type' => cls,
        'ref' => register_ref ? register_var_ref(val) : 0,
        'named' => 4
      }
    end

    if defined?(Table) && val.is_a?(Table)
      dims =
        if val.zsize > 1
          "#{val.xsize}x#{val.ysize}x#{val.zsize}"
        elsif val.ysize > 1
          "#{val.xsize}x#{val.ysize}"
        else
          val.xsize.to_s
        end
      return {
        'value' => "Table(#{dims})",
        'type' => cls,
        'ref' => register_ref ? register_var_ref(val) : 0,
        'named' => 3
      }
    end

    if defined?(Sprite) && val.is_a?(Sprite)
      return describe_rgss_sprite(val, cls, register_ref)
    end

    if defined?(Viewport) && val.is_a?(Viewport)
      return describe_rgss_viewport(val, cls, register_ref)
    end

    if defined?(Window) && val.is_a?(Window)
      return describe_rgss_window(val, cls, register_ref)
    end

    if defined?(Bitmap) && val.is_a?(Bitmap)
      return describe_rgss_bitmap(val, cls, register_ref)
    end

    if defined?(Font) && val.is_a?(Font)
      return describe_rgss_font(val, cls, register_ref)
    end

    if val.is_a?(Struct)
      return {
        'value' => "#<#{cls}>",
        'type' => cls,
        'ref' => register_ref ? register_var_ref(val) : 0,
        'named' => val.members.size
      }
    end

    if val.is_a?(Module)
      mod_name = begin
        n = val.name
        (n && !n.empty?) ? n.to_s : safe_short_inspect(val, cls)
      rescue StandardError
        safe_short_inspect(val, cls)
      end
      ivar_count = val.instance_variables.size
      cvar_count = safe_class_variables(val).size
      total = ivar_count + cvar_count
      if total > 0
        return {
          'value' => mod_name,
          'type' => cls,
          'ref' => register_ref ? register_var_ref(val) : 0,
          'named' => total
        }
      end
      return { 'value' => mod_name, 'type' => cls, 'ref' => 0 }
    end

    if val.respond_to?(:instance_variables)
      ivars = val.instance_variables
      if !ivars.empty?
        return {
          'value' => "#<#{cls}>",
          'type' => cls,
          'ref' => register_ref ? register_var_ref(val) : 0,
          'named' => ivars.size
        }
      end
    end

    { 'value' => safe_short_inspect(val, cls), 'type' => cls, 'ref' => 0 }
  end

  def self.format_hash_key(key)
    if key.is_a?(Symbol)
      ":#{key}"
    elsif key.is_a?(String)
      key.inspect
    else
      key.to_s
    end
  rescue StandardError
    '<key>'
  end

  def self.handle_set_variable(req_id, ref, name, expr)
    if @paused_binding.nil?
      @transport.send_msg({
        'type' => 'response',
        'req_id' => req_id,
        'ok' => false,
        'error' => 'not available'
      })
      return
    end

    new_val = eval(expr, @paused_binding)
    assign_variable(ref, name, new_val)

    info = describe_value(new_val)
    body = {
      'value' => info['value'],
      'type' => info['type'],
      'ref' => info['ref']
    }
    body['indexed'] = info['indexed'] if info['indexed']
    body['named'] = info['named'] if info['named']

    @transport.send_msg({
      'type' => 'response',
      'req_id' => req_id,
      'ok' => true,
      'body' => body
    })
  rescue Exception => e
    @transport.send_msg({
      'type' => 'response',
      'req_id' => req_id,
      'ok' => false,
      'error' => format_eval_error(e)
    })
  end

  def self.format_eval_error(e)
    if e.is_a?(NameError) && e.respond_to?(:name) && e.name
      raw_msg = e.message.to_s
      if e.is_a?(NoMethodError) || raw_msg.start_with?('undefined local variable or method')
        begin
          recv_cls = safe_class_name(e.receiver)
          kind = e.is_a?(NoMethodError) ? 'method' : 'local variable or method'
          return "#{e.class}: undefined #{kind} '#{e.name}' for #{recv_cls}"
        rescue StandardError
          # Fall through when receiver is unavailable
        end
      end
    end
    msg = e.message.to_s
    msg = msg[0, 240] + '...' if msg.length > 240
    "#{e.class}: #{msg}"
  end

  def self.assign_variable(ref, name, new_val)
    case ref
    when SCOPE_LOCALS
      @paused_binding.local_variable_set(name.to_sym, new_val)

    when SCOPE_SELF
      slf = @paused_binding.receiver
      if name.start_with?('@@') && slf.is_a?(Module)
        slf.class_variable_set(name.to_sym, new_val)
      elsif name.start_with?('@') && !name.start_with?('@@')
        slf.instance_variable_set(name.to_sym, new_val)
      else
        raise "Cannot modify read-only entry '#{name}'"
      end

    when SCOPE_GLOBALS
      unless /^\\$[A-Za-z_][A-Za-z0-9_]*$/.match?(name)
        raise "Invalid global variable name '#{name}'"
      end
      @_assign_tmp = new_val
      begin
        eval("#{name} = RGSSDebugAgent.instance_variable_get(:@_assign_tmp)", TOPLEVEL_BINDING)
      ensure
        @_assign_tmp = nil
      end

    else
      target = @var_refs[ref]
      raise 'Variable container is no longer available' unless target

      if target.is_a?(Array)
        m = /^\\[(\\d+)\\]$/.match(name)
        raise "Invalid array index '#{name}'" unless m
        target[m[1].to_i] = new_val
      elsif target.is_a?(Hash)
        matched = target.keys.find { |k| format_hash_key(k) == name }
        raise "Hash key '#{name}' not found" if matched.nil? && !target.key?(nil)
        target[matched] = new_val
      elsif (defined?(Color) && target.is_a?(Color)) ||
            (defined?(Tone) && target.is_a?(Tone)) ||
            (defined?(Rect) && target.is_a?(Rect)) ||
            (defined?(Sprite) && target.is_a?(Sprite)) ||
            (defined?(Viewport) && target.is_a?(Viewport)) ||
            (defined?(Window) && target.is_a?(Window)) ||
            (defined?(Font) && target.is_a?(Font))
        if name.start_with?('@') && !name.start_with?('@@')
          target.instance_variable_set(name.to_sym, new_val)
        else
          setter = "#{name}="
          raise "Cannot modify property '#{name}'" unless target.respond_to?(setter)
          target.public_send(setter, new_val)
        end
      elsif defined?(Table) && target.is_a?(Table)
        m = /^\\[(\\d+)\\]$/.match(name)
        raise "Cannot modify property '#{name}'" unless m
        target[m[1].to_i] = new_val
      elsif target.is_a?(Struct)
        target[name.to_sym] = new_val
      elsif target.is_a?(Module) && name.start_with?('@@')
        target.class_variable_set(name.to_sym, new_val)
      elsif name.start_with?('@') && !name.start_with?('@@')
        target.instance_variable_set(name.to_sym, new_val)
      else
        raise "Cannot modify property '#{name}'"
      end
    end
  end

  def self.handle_completions(req_id, text, column)
    targets = []
    if @paused_binding
      col = column > 0 ? [column - 1, text.length].min : text.length
      before = text[0, col] || ''
      targets = compute_completions(before, @paused_binding)
    end

    @transport.send_msg({
      'type' => 'response',
      'req_id' => req_id,
      'ok' => true,
      'body' => { 'targets' => targets }
    })
  rescue StandardError
    @transport.send_msg({
      'type' => 'response',
      'req_id' => req_id,
      'ok' => true,
      'body' => { 'targets' => [] }
    })
  end

  def self.compute_completions(before, bnd)
    max_items = 60
    # 1. Member access completion: safe_receiver.prefix
    if (m = /((?:::|\\$|@@?)?[A-Za-z_][A-Za-z0-9_]*(?:(?:\\.|::)[A-Za-z_][A-Za-z0-9_?!]*)*)\\.([A-Za-z0-9_?!]*)$/.match(before))
      recv_expr = m[1]
      prefix = m[2]
      status, recv = eval_hover_chain(recv_expr)
      return [] unless status == :ok
      own_methods = (
        recv.is_a?(Module) ? recv.methods(false) : (recv.methods(false) + recv.class.instance_methods(false))
      ).map(&:to_s)
      all_methods = recv.methods(true).map(&:to_s)
      own_set = {}
      own_methods.each { |n| own_set[n] = true }
      matched = all_methods.select { |n| n.start_with?(prefix) && /^[A-Za-z_]/.match?(n) }
      matched.uniq!
      matched.sort_by! { |n| [own_set[n] ? 0 : 1, n] }
      return matched.first(max_items).map { |n| { 'label' => n, 'type' => 'method' } }
    end

    # 2. Global variable completion: $prefix
    if (m = /(\\$[A-Za-z0-9_]*)$/.match(before))
      prefix = m[1]
      names = global_variables.map(&:to_s).select do |n|
        n.start_with?(prefix) &&
          (!@ignore_internal_globals || (!IGNORED_GLOBALS[n] && !/^\\$\\d+$/.match?(n)))
      end
      names.sort!
      return names.first(max_items).map { |n| { 'label' => n, 'type' => 'variable' } }
    end

    # 3. Class variable completion: @@prefix
    if (m = /(@@[A-Za-z0-9_]*)$/.match(before))
      prefix = m[1]
      slf = bnd.receiver
      mod = slf.is_a?(Module) ? slf : slf.class
      names = safe_class_variables(mod).map(&:to_s).select { |n| n.start_with?(prefix) }
      names.sort!
      return names.first(max_items).map { |n| { 'label' => n, 'type' => 'field' } }
    end

    # 4. Instance variable completion: @prefix
    if (m = /(@[A-Za-z0-9_]*)$/.match(before))
      prefix = m[1]
      slf = bnd.receiver
      names = slf.respond_to?(:instance_variables) ? slf.instance_variables.map(&:to_s) : []
      names = names.select { |n| n.start_with?(prefix) }.sort
      return names.first(max_items).map { |n| { 'label' => n, 'type' => 'field' } }
    end

    # 5. Constant / Class / Module completion: UppercasePrefix
    if (m = /([A-Z][A-Za-z0-9_]*)$/.match(before))
      prefix = m[1]
      names = Object.constants.map(&:to_s).select { |n| n.start_with?(prefix) }.sort
      return names.first(max_items).map { |n| { 'label' => n, 'type' => 'class' } }
    end

    # 6. Local variable + receiver method completion
    if (m = /([a-z_][A-Za-z0-9_?!]*)$/.match(before))
      prefix = m[1]
      out = []
      seen = {}
      bnd.local_variables.map(&:to_s).sort.each do |n|
        next unless n.start_with?(prefix)
        seen[n] = true
        out << { 'label' => n, 'type' => 'variable' }
      end
      slf = bnd.receiver
      methods_list = (slf.methods(false) + slf.private_methods(false)).map(&:to_s).uniq.sort
      methods_list.each do |n|
        next if seen[n] || !n.start_with?(prefix) || !/^[a-z_]/.match?(n)
        out << { 'label' => n, 'type' => 'method' }
        break if out.size >= max_items
      end
      return out
    end

    []
  end

  def self.safe_hover_method?(receiver, name, allow_private)
    sym = name.to_sym
    return :missing unless receiver.respond_to?(sym, allow_private)

    # Bang methods are never auto-evaluated on hover regardless of arity
    return :unsafe if name.end_with?('!')

    m = receiver.method(sym)
    # Methods requiring arguments cannot be called with 0 args on hover
    return :missing unless m.arity == 0 || m.arity == -1

    # 1. Predicate methods ending in '?' are treated as immutable queries by convention
    return :safe if name.end_with?('?')

    iseq = defined?(RubyVM::InstructionSequence) ? RubyVM::InstructionSequence.of(m) : :unknown

    # 2. attr_reader / attr_accessor (and aliases): VM_METHOD_TYPE_IVAR has nil iseq + source_location
    return :safe if iseq.nil? && !m.source_location.nil? && m.arity == 0

    # 3. Struct field readers
    return :safe if receiver.is_a?(Struct) && receiver.members.include?(sym)

    # 4. Whitelisted native C / RGSS read-only getters
    return :safe if iseq.nil? && m.source_location.nil? && SAFE_NATIVE_GETTERS[name]

    # Any other Ruby def method or non-whitelisted native method is skipped on hover
    :unsafe
  rescue StandardError
    :missing
  end

  def self.parse_hover_chain(expr)
    tokens = []
    pos = 0
    len = expr.length

    if (m = /\\A::([A-Z][A-Za-z0-9_]*)/.match(expr))
      tokens << [:const_root, m[1]]
      pos = m[0].length
    elsif (m = /\\Aself(?![A-Za-z0-9_?!])/.match(expr))
      tokens << [:self]
      pos = m[0].length
    elsif (m = /\\A(\\$[A-Za-z_][A-Za-z0-9_]*)/.match(expr))
      tokens << [:global, m[1]]
      pos = m[0].length
    elsif (m = /\\A(@@[A-Za-z_][A-Za-z0-9_]*)/.match(expr))
      tokens << [:cvar, m[1]]
      pos = m[0].length
    elsif (m = /\\A(@[A-Za-z_][A-Za-z0-9_]*)/.match(expr))
      tokens << [:ivar, m[1]]
      pos = m[0].length
    elsif (m = /\\A([A-Z][A-Za-z0-9_]*)(?![?!])/.match(expr))
      tokens << [:const, m[1]]
      pos = m[0].length
    elsif (m = /\\A([A-Za-z_][A-Za-z0-9_]*[?!]?)/.match(expr))
      tokens << [:ident, m[1]]
      pos = m[0].length
    else
      return nil
    end

    while pos < len
      rest = expr[pos..-1]
      if (m = /\\A::([A-Z][A-Za-z0-9_]*)/.match(rest))
        tokens << [:const_step, m[1]]
        pos += m[0].length
      elsif (m = /\\A(&?\\.)([A-Za-z_][A-Za-z0-9_]*[?!]?)/.match(rest))
        tokens << [:call, m[2], m[1] == '&.']
        pos += m[0].length
      elsif (m = /\\A\\[([^\\[\\]()]+)\\]/.match(rest))
        tokens << [:index, m[1]]
        pos += m[0].length
      else
        return nil
      end
    end

    tokens
  end

  def self.eval_hover_chain(expr, depth = 0)
    return [:error, 'Expression too deeply nested'] if depth > 4

    tokens = parse_hover_chain(expr)
    return [:not_chain, nil] if tokens.nil?

    root = tokens[0]
    cur = nil

    case root[0]
    when :self
      cur = @paused_binding.receiver
    when :global
      cur = eval(root[1], TOPLEVEL_BINDING)
    when :ivar
      cur = @paused_binding.receiver.instance_variable_get(root[1].to_sym)
    when :cvar
      slf = @paused_binding.receiver
      mod = slf.is_a?(Module) ? slf : slf.class
      unless mod.class_variable_defined?(root[1].to_sym)
        return [:error, "uninitialized class variable #{root[1]}"]
      end
      cur = mod.class_variable_get(root[1].to_sym)
    when :const_root
      cur = Object.const_get(root[1])
    when :const
      cur = eval(root[1], @paused_binding)
    when :ident
      name = root[1]
      if !name.end_with?('?', '!') && @paused_binding.local_variable_defined?(name.to_sym)
        cur = @paused_binding.local_variable_get(name.to_sym)
      else
        slf = @paused_binding.receiver
        status = safe_hover_method?(slf, name, true)
        return [:unsafe, nil] if status == :unsafe
        return [:error, "undefined local variable or method '#{name}'"] if status != :safe
        cur = slf.send(name.to_sym)
      end
    end

    tokens[1..-1].each do |step|
      case step[0]
      when :const_step
        return [:error, 'not a class/module'] unless cur.is_a?(Module)
        cur = cur.const_get(step[1])
      when :call
        name = step[1]
        safe_nav = step[2]
        if safe_nav && cur.nil?
          cur = nil
          next
        end
        status = safe_hover_method?(cur, name, false)
        return [:unsafe, nil] if status == :unsafe
        if status != :safe
          return [:error, "undefined method '#{name}' for #{safe_class_name(cur)}"]
        end
        cur = cur.public_send(name.to_sym)
      when :index
        inner = step[1].strip
        key = nil
        if /\\A-?\\d+\\z/.match?(inner)
          key = inner.to_i
        elsif (km = /\\A:([A-Za-z_][A-Za-z0-9_]*[?!]?)\\z/.match(inner))
          key = km[1].to_sym
        elsif !inner.include?('\\\\') && (km = /\\A'([^']*)'\\z/.match(inner))
          key = km[1]
        elsif !inner.include?('\\\\') && (km = /\\A"([^"#]*)"\\z/.match(inner))
          key = km[1]
        else
          k_status, k_val = eval_hover_chain(inner, depth + 1)
          return [:unsafe, nil] if k_status == :unsafe
          return [:error, 'cannot evaluate index'] unless k_status == :ok
          key = k_val
        end

        if cur.is_a?(Array) || cur.is_a?(String)
          return [:error, 'invalid index'] unless key.is_a?(Integer)
          cur = cur[key]
        elsif cur.is_a?(Hash)
          cur = cur.default_proc ? (cur.key?(key) ? cur[key] : nil) : cur[key]
        elsif cur.is_a?(Struct)
          cur = cur[key]
        elsif defined?(Table) && cur.is_a?(Table)
          return [:error, 'invalid index'] unless key.is_a?(Integer)
          cur = cur[key]
        elsif cur.respond_to?(:[])
          return [:unsafe, nil]
        else
          return [:error, "undefined method '[]' for #{safe_class_name(cur)}"]
        end
      end
    end

    [:ok, cur]
  rescue Exception => e
    [:error, format_eval_error(e)]
  end

  def self.handle_evaluate(req_id, expr, context = '')
    if @paused_binding.nil?
      @transport.send_msg({
        'type' => 'response',
        'req_id' => req_id,
        'ok' => false,
        'error' => 'not available'
      })
      return
    end

    if context == 'hover'
      status, val = eval_hover_chain(expr.strip)
      case status
      when :ok
        result = val
      when :unsafe
        @transport.send_msg({
          'type' => 'response',
          'req_id' => req_id,
          'ok' => true,
          'body' => { 'result' => HOVER_SKIPPED_MSG, 'type' => '', 'ref' => 0 }
        })
        return
      when :error
        @transport.send_msg({
          'type' => 'response',
          'req_id' => req_id,
          'ok' => false,
          'error' => val.to_s
        })
        return
      else
        # User explicitly selected a non-chain expression and hovered it
        scrubbed = expr.gsub(/'(?:\\\\.|[^'])*'|"(?:\\\\.|[^"])*"/, ' ')
        if /[A-Za-z0-9_]!(?![=~A-Za-z0-9_])/.match?(scrubbed)
          @transport.send_msg({
            'type' => 'response',
            'req_id' => req_id,
            'ok' => true,
            'body' => { 'result' => HOVER_SKIPPED_MSG, 'type' => '', 'ref' => 0 }
          })
          return
        end
        result = eval(expr, @paused_binding)
      end
    else
      result = eval(expr, @paused_binding)
    end

    info = describe_value(result)
    body = {
      'result' => info['value'],
      'type' => info['type'],
      'ref' => info['ref']
    }
    body['indexed'] = info['indexed'] if info['indexed']
    body['named'] = info['named'] if info['named']

    @transport.send_msg({
      'type' => 'response',
      'req_id' => req_id,
      'ok' => true,
      'body' => body
    })
  rescue Exception => e
    @transport.send_msg({
      'type' => 'response',
      'req_id' => req_id,
      'ok' => false,
      'error' => format_eval_error(e)
    })
  end

  def self.rgss_disposed?(obj)
    obj.respond_to?(:disposed?) && obj.disposed?
  rescue StandardError
    false
  end

  def self.expand_rgss_object(obj, props, check_disposed = true)
    vars = []
    disposed = check_disposed && rgss_disposed?(obj)
    vars << serialize_var('disposed?', disposed) if check_disposed && obj.respond_to?(:disposed?)
    unless disposed
      props.each do |prop|
        next unless obj.respond_to?(prop)
        val = begin
          obj.public_send(prop)
        rescue StandardError => e
          "<error: #{e.message}>"
        end
        vars << serialize_var(prop, val)
      end
    end
    if obj.respond_to?(:instance_variables)
      obj.instance_variables.sort.each do |ivar|
        val = begin
          obj.instance_variable_get(ivar)
        rescue StandardError => e
          "<error: #{e.message}>"
        end
        vars << serialize_var(ivar.to_s, val)
      end
    end
    vars
  end

  def self.describe_rgss_sprite(val, cls, register_ref = true)
    summary =
      if rgss_disposed?(val)
        "#<#{cls} (disposed)>"
      else
        x = val.respond_to?(:x) ? val.x : '?'
        y = val.respond_to?(:y) ? val.y : '?'
        z = val.respond_to?(:z) ? val.z : '?'
        vis = val.respond_to?(:visible) ? val.visible : '?'
        "#<#{cls} (x=#{x}, y=#{y}, z=#{z}, vis=#{vis})>"
      end
    { 'value' => summary, 'type' => cls, 'ref' => register_ref ? register_var_ref(val) : 0 }
  rescue StandardError
    { 'value' => "#<#{cls}>", 'type' => cls, 'ref' => register_ref ? register_var_ref(val) : 0 }
  end

  def self.describe_rgss_viewport(val, cls, register_ref = true)
    summary =
      if rgss_disposed?(val)
        "#<#{cls} (disposed)>"
      else
        r = val.respond_to?(:rect) ? val.rect : nil
        r_str = r ? "#{r.x},#{r.y},#{r.width}x#{r.height}" : '?'
        z = val.respond_to?(:z) ? val.z : '?'
        vis = val.respond_to?(:visible) ? val.visible : '?'
        "#<#{cls} (rect=#{r_str}, z=#{z}, vis=#{vis})>"
      end
    { 'value' => summary, 'type' => cls, 'ref' => register_ref ? register_var_ref(val) : 0 }
  rescue StandardError
    { 'value' => "#<#{cls}>", 'type' => cls, 'ref' => register_ref ? register_var_ref(val) : 0 }
  end

  def self.describe_rgss_window(val, cls, register_ref = true)
    summary =
      if rgss_disposed?(val)
        "#<#{cls} (disposed)>"
      else
        x = val.respond_to?(:x) ? val.x : '?'
        y = val.respond_to?(:y) ? val.y : '?'
        w = val.respond_to?(:width) ? val.width : '?'
        h = val.respond_to?(:height) ? val.height : '?'
        vis = val.respond_to?(:visible) ? val.visible : '?'
        "#<#{cls} (x=#{x}, y=#{y}, #{w}x#{h}, vis=#{vis})>"
      end
    { 'value' => summary, 'type' => cls, 'ref' => register_ref ? register_var_ref(val) : 0 }
  rescue StandardError
    { 'value' => "#<#{cls}>", 'type' => cls, 'ref' => register_ref ? register_var_ref(val) : 0 }
  end

  def self.describe_rgss_bitmap(val, cls, register_ref = true)
    summary =
      if rgss_disposed?(val)
        "#<#{cls} (disposed)>"
      else
        w = val.respond_to?(:width) ? val.width : '?'
        h = val.respond_to?(:height) ? val.height : '?'
        "#<#{cls} (#{w}x#{h})>"
      end
    { 'value' => summary, 'type' => cls, 'ref' => register_ref ? register_var_ref(val) : 0 }
  rescue StandardError
    { 'value' => "#<#{cls}>", 'type' => cls, 'ref' => register_ref ? register_var_ref(val) : 0 }
  end

  def self.describe_rgss_font(val, cls, register_ref = true)
    name = val.respond_to?(:name) ? val.name.inspect : '?'
    size = val.respond_to?(:size) ? val.size : '?'
    { 'value' => "Font(#{name}, #{size}px)", 'type' => cls, 'ref' => register_ref ? register_var_ref(val) : 0 }
  rescue StandardError
    { 'value' => "#<#{cls}>", 'type' => cls, 'ref' => register_ref ? register_var_ref(val) : 0 }
  end

  def self.safe_class_variables(mod)
    mod.class_variables
  rescue StandardError
    []
  end

  def self.module_has_vars?(mod)
    !mod.instance_variables.empty? || !safe_class_variables(mod).empty?
  rescue StandardError
    false
  end

  def self.safe_class_name(obj)
    obj.class.name.to_s
  rescue StandardError
    'Object'
  end

  def self.safe_short_inspect(obj, cls)
    str = obj.inspect.to_s
    if str.length > MAX_OBJECT_PREVIEW
      "#<#{cls}>"
    else
      str
    end
  rescue StandardError
    "#<#{cls}>"
  end

  #----------------------------------------------------------------------------
  # * Path Normalization & Stack Frames (with per-path caching)
  #----------------------------------------------------------------------------
  def self.normalize_slashes(p)
    p.to_s.gsub('\\\\', '/')
  end

  def self.normalize_key(raw_path)
    p = normalize_slashes(raw_path)
    p_down = p.downcase
    if p_down.start_with?(@root_prefix)
      p_down[@root_prefix.length..]
    elsif p_down.start_with?('./')
      p_down[2..]
    else
      p_down
    end
  end

  def self.cached_normalize_key(raw_path)
    @path_key_cache[raw_path] ||= normalize_key(raw_path)
  end

  def self.to_relative_display(raw_path)
    p = normalize_slashes(raw_path)
    p_down = p.downcase
    if p_down.start_with?(@root_prefix)
      p[@root_prefix.length..]
    elsif p.start_with?('./')
      p[2..]
    else
      p
    end
  end

  def self.cached_internal_file?(key, raw_path)
    cached = @internal_path_cache[raw_path]
    return cached unless cached.nil?
    @internal_path_cache[raw_path] = internal_file?(key, raw_path)
  end

  def self.binary_bundle_key?(key)
    key.end_with?('.rxdata', '.rvdata', '.rvdata2')
  end

  def self.internal_file?(key, raw_path)
    return true if key == @agent_key
    return true if raw_path.nil? || raw_path.empty?
    return true if raw_path.start_with?('<')
    return true if raw_path == '(eval)'
    return true if raw_path.include?('RGSS Script Editor Loader')
    return true if raw_path.start_with?('Section')
    return true if raw_path.start_with?('{')
    false
  end

  def self.build_stack_frames(top_file, top_line)
    frames = []
    top_key = cached_normalize_key(top_file)

    caller_locations.each do |loc|
      f = loc.absolute_path || loc.path
      next unless f
      k = cached_normalize_key(f)
      next if cached_internal_file?(k, f)

      fn = loc.label || '<main>'
      if frames.empty? && k == top_key
        frames << {
          'id' => 0,
          'name' => fn,
          'file' => to_relative_display(top_file),
          'line' => top_line
        }
        next
      end

      if frames.empty?
        frames << {
          'id' => 0,
          'name' => '<main>',
          'file' => to_relative_display(top_file),
          'line' => top_line
        }
      end

      frames << {
        'id' => frames.size,
        'name' => fn,
        'file' => to_relative_display(f),
        'line' => loc.lineno
      }
      break if frames.size >= MAX_STACK_FRAMES
    end

    if frames.empty?
      frames << {
        'id' => 0,
        'name' => '<main>',
        'file' => to_relative_display(top_file),
        'line' => top_line
      }
    end

    frames
  end
end
`;
}
